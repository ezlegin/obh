import assert from "node:assert/strict"
import test from "node:test"

import {
  createPay,
  MemoryPaymentStore,
  type PaymentGatewayAdapter,
} from "../src/index.js"

/** A card-to-card gateway confirmed later (e.g. from the bank SMS). */
function fakeCardTransfer() {
  const state = { paid: false, verifies: 0 }
  const adapter: PaymentGatewayAdapter = {
    code: "cardtransfer",
    pollable: true,
    descriptor: {
      code: "cardtransfer",
      name: "Card to card",
      displayName: "کارت به کارت",
      description: "Test",
      kind: "card",
      requiresCustomerMobile: false,
      minAmount: "10000",
      maxAmount: "150000000",
    },
    isConfigured: () => true,
    async createCheckoutSession(input) {
      return {
        providerSessionId: input.paymentReference,
        providerReference: null,
        checkoutUrl: input.callbackUrl,
        redirect: {
          method: "GET",
          url: input.callbackUrl,
          transfer: {
            cardNumber: "6104338956691972",
            cardHolder: "Test",
            bankName: "ملت",
            sheba: null,
            amount: input.amount,
            trackingCode: input.gatewayOrderId,
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
        },
        expiresAt: new Date(Date.now() + 30 * 60_000),
        resultCode: 0,
        resultMessage: "Waiting",
      }
    },
    async verifyPayment(input) {
      state.verifies += 1
      return {
        status: state.paid ? "COMPLETED" : "PENDING",
        providerReference: state.paid ? "SMS-1" : "",
        traceNumber: null,
        maskedCardNumber: null,
        resultCode: state.paid ? 0 : -1,
        resultMessage: state.paid ? "Matched" : "Waiting",
        verifiedAmount: state.paid ? (input.expectedAmount ?? null) : null,
        verifiedOrderId: null,
        verifiedAt: state.paid ? new Date() : null,
        failureReason: null,
        metadata: {},
      }
    },
    parseCallback() {
      return {
        sessionId: null,
        gatewayOrderId: null,
        outcome: "verify",
        resultCode: 0,
        resultText: "",
        providerReference: null,
        maskedCardNumber: null,
        payload: {},
      }
    },
  }
  const store = new MemoryPaymentStore()
  const pay = createPay({
    service: "demo",
    baseUrl: "https://shop.example",
    store,
    gateways: [adapter],
    report: false,
  })
  return { pay, store, state }
}

test("a gateway's maxAmount is refused by pay.start", async () => {
  const { pay } = fakeCardTransfer()
  await assert.rejects(
    pay.start({ orderId: "o-big", amount: "150000010", gateway: "cardtransfer", description: "big" }),
    /at most 150000000/
  )
})

test("redirect.transfer reaches the service unchanged", async () => {
  const { pay } = fakeCardTransfer()
  const { redirect } = await pay.start({
    orderId: "o-1",
    amount: "192360",
    gateway: "cardtransfer",
    description: "x",
  })
  assert.equal(redirect.method, "GET")
  assert.ok(redirect.method === "GET" && redirect.transfer)
  assert.equal(redirect.method === "GET" ? redirect.transfer?.amount : null, "192360")
})

test("a pollable gateway is verified by recheck without any callback", async () => {
  const { pay, state } = fakeCardTransfer()
  const { payment } = await pay.start({
    orderId: "o-2",
    amount: "500000",
    gateway: "cardtransfer",
    description: "x",
  })
  assert.equal((await pay.recheck(payment.reference))?.status, "pending")
  state.paid = true
  assert.equal((await pay.recheck(payment.reference))?.status, "completed")
})

test("reconcile polls a pollable gateway and keeps it pending until twice the TTL", async () => {
  const { pay, store, state } = fakeCardTransfer()
  const { payment } = await pay.start({
    orderId: "o-3",
    amount: "500000",
    gateway: "cardtransfer",
    description: "x",
  })
  // Older than the TTL (30 min) but not twice it: still asked, not expired.
  await store.update(payment.reference, { createdAt: new Date(Date.now() - 40 * 60_000) })
  let summary = await pay.reconcile()
  assert.equal(summary.expired, 0)
  assert.ok(state.verifies >= 1)
  assert.equal((await pay.get(payment.reference))?.status, "pending")

  state.paid = true
  summary = await pay.reconcile()
  assert.equal(summary.reverified, 1)
  assert.equal((await pay.get(payment.reference))?.status, "completed")
})
