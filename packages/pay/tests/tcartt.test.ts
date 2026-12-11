import assert from "node:assert/strict"
import test from "node:test"

import { createPay, MemoryPaymentStore } from "../src/index.js"
import { tcarttPaymentAdapter } from "../src/gateways/tcartt.js"

type Call = { method: string; url: string; headers: Headers; body: unknown }

/** Stubs fetch with a Tcartt that holds one invoice whose status we set. */
function fakeTcartt() {
  const calls: Call[] = []
  const state = {
    status: "pending",
    externalOrderId: null as string | null,
    httpStatus: 200,
  }

  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      body,
    })

    if (init?.method === "POST" && url.endsWith("/api/v1/invoices")) {
      state.externalOrderId = body.external_order_id
      return Response.json(
        {
          ok: true,
          invoice_id: 104,
          tracking_code: "TCO-ABCD",
          payment_url: "https://tcartt.com/order/104?t=x",
          status: "pending",
          base_price_toman: body.amount_toman,
          platform_fee_toman: 350,
          unique_amount_toman: body.amount_toman + 457,
          card_number: "6037997225150961",
          card_number_formatted: "\u20666037-9972-2515-0961\u2069",
          card_holder: "افق برنامه هوشمند",
          bank_name: "ملی",
          sheba: "IR21 0170 0000 0022 1096 7080 06",
          expires_at: "2026-08-20T10:30:00",
          external_order_id: body.external_order_id,
        },
        { status: 201 }
      )
    }

    if (url.endsWith("/api/v1/invoices/104")) {
      if (state.httpStatus !== 200) {
        return Response.json(
          { ok: false, error: "boom" },
          { status: state.httpStatus }
        )
      }
      return Response.json({
        ok: true,
        invoice_id: 104,
        tracking_code: "TCO-ABCD",
        status: state.status,
        base_price_toman: 50000,
        platform_fee_toman: 350,
        unique_amount_toman: 50457,
        external_order_id: state.externalOrderId,
        paid_at: state.status === "paid" ? "2026-08-20T10:15:00" : null,
      })
    }

    return Response.json({ ok: false, error: "not found" }, { status: 404 })
  }) as typeof fetch

  return { calls, state }
}

function makePay() {
  process.env.TCARTT_API_KEY = "test-key-123456"
  const store = new MemoryPaymentStore()
  const pay = createPay({
    service: "demo",
    baseUrl: "https://shop.example",
    store,
    gateways: ["tcartt"],
    report: false,
  })
  return { pay, store }
}

test("Tcartt opens an invoice in Toman with our callback as return and notify URL", async () => {
  const { calls } = fakeTcartt()
  const { pay } = makePay()

  const { payment, redirect } = await pay.start({
    orderId: "o-1",
    amount: "500000",
    description: "Pack",
  })

  assert.deepEqual(redirect, {
    method: "GET",
    url: "https://tcartt.com/order/104?t=x",
    transfer: {
      cardNumber: "6037997225150961",
      cardHolder: "افق برنامه هوشمند",
      bankName: "ملی",
      sheba: "IR210170000000221096708006",
      amount: "504570",
      trackingCode: "TCO-ABCD",
      expiresAt: "2026-08-20T07:00:00.000Z",
    },
  })
  assert.equal(payment.providerSessionId, "104")
  assert.equal(payment.providerReference, "TCO-ABCD")

  const create = calls[0]!
  assert.equal(create.headers.get("authorization"), "Bearer test-key-123456")
  const body = create.body as Record<string, unknown>
  assert.equal(body.amount_toman, 50000)
  assert.equal(body.external_order_id, payment.gatewayOrderId)
  assert.equal(body.return_url, "https://shop.example/api/pay/tcartt/callback")
  assert.equal(body.callback_url, body.return_url)
})

test("Tcartt rejects Rial amounts that are not whole Toman", async () => {
  fakeTcartt()
  makePay()
  await assert.rejects(
    tcarttPaymentAdapter.createCheckoutSession({
      paymentReference: "PAY-1",
      gatewayOrderId: "1",
      serviceSlug: "demo",
      amount: "500005",
      currency: "IRR",
      description: "x",
      returnUrl: null,
      callbackUrl: "https://shop.example/cb",
      metadata: {},
    }),
    /whole Toman/
  )
})

test("Tcartt refuses amounts above the 15M Toman card-to-card cap", async () => {
  const tcartt = fakeTcartt()
  const { pay } = makePay()
  await assert.rejects(
    pay.start({
      orderId: "o-big",
      amount: "150000010",
      gateway: "tcartt",
      description: "big",
    }),
    /at most 150000000/
  )
  await assert.rejects(
    tcarttPaymentAdapter.createCheckoutSession({
      paymentReference: "PAY-2",
      gatewayOrderId: "2",
      serviceSlug: "demo",
      amount: "150000010",
      currency: "IRR",
      description: "x",
      returnUrl: null,
      callbackUrl: "https://shop.example/cb",
      metadata: {},
    }),
    /capped/
  )
  assert.equal(tcartt.calls.length, 0)
  assert.equal(tcarttPaymentAdapter.descriptor.maxAmount, "150000000")
})

test("A Tcartt callback never completes a payment by itself; the invoice lookup does", async () => {
  const tcartt = fakeTcartt()
  const { pay } = makePay()
  const { payment } = await pay.start({
    orderId: "o-2",
    amount: "500000",
    description: "Pack",
  })

  // Buyer returns before the SMS arrived; a forged "paid" in the URL is ignored.
  const early = await pay.handleCallback("tcartt", {
    invoice_id: "104",
    status: "paid",
  })
  assert.equal(early.payment.status, "pending")

  tcartt.state.status = "paid"
  const done = await pay.handleCallback("tcartt", {
    event: "payment.confirmed",
    invoice_id: "104",
  })
  assert.equal(done.payment.status, "completed")
  assert.equal(done.payment.amount, payment.amount)
  assert.equal(done.payment.traceNumber, "TCO-ABCD")
})

test("reconcile asks Tcartt about pending invoices that never had a callback", async () => {
  const tcartt = fakeTcartt()
  const { pay, store } = makePay()
  const { payment } = await pay.start({
    orderId: "o-3",
    amount: "500000",
    description: "Pack",
  })
  await store.update(payment.reference, {
    createdAt: new Date(Date.now() - 5 * 60_000),
  })

  assert.equal((await pay.reconcile()).reverified, 0)
  assert.equal((await pay.get(payment.reference))?.status, "pending")

  tcartt.state.status = "paid"
  assert.equal((await pay.reconcile()).reverified, 1)
  assert.equal((await pay.get(payment.reference))?.status, "completed")
})

test("Tcartt expiry fails the payment; lookup errors keep it pending", async () => {
  const tcartt = fakeTcartt()
  const { pay } = makePay()
  const { payment } = await pay.start({
    orderId: "o-4",
    amount: "500000",
    description: "Pack",
  })

  tcartt.state.httpStatus = 503
  assert.equal((await pay.recheck(payment.reference))?.status, "pending")

  tcartt.state.httpStatus = 200
  tcartt.state.status = "expired"
  assert.equal((await pay.recheck(payment.reference))?.status, "failed")
})

test("An invoice for another order is never accepted", async () => {
  const tcartt = fakeTcartt()
  const { pay } = makePay()
  const { payment } = await pay.start({
    orderId: "o-5",
    amount: "500000",
    description: "Pack",
  })
  tcartt.state.status = "paid"
  tcartt.state.externalOrderId = "999999"

  const result = await pay.handleCallback("tcartt", { invoice_id: "104" })
  assert.equal(result.payment.status, "pending")
  assert.match(result.payment.resultText ?? "", /belongs to order/)
  assert.equal(payment.status, "pending")
})
