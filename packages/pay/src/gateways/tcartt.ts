import {
  PaymentProviderError,
  type CheckoutSession,
  type CheckoutSessionInput,
  type PaymentGatewayAdapter,
  type VerifyPaymentInput,
  type VerifyPaymentResult,
} from "../types.js"

export const TCARTT_PROVIDER_CODE = "tcartt"
export const TCARTT_PROVIDER_NAME = "Tcartt (card-to-card)"

const TCARTT_DEFAULT_HOST = "https://tcartt.com"
const TCARTT_TIMEOUT_MS = 15_000
const TCARTT_EXPIRES_MINUTES = 30
/** Tcartt's minimum invoice: 1,000 Toman. */
const TCARTT_MIN_RIAL = 10_000n
/**
 * Iranian banks cap card-to-card transfers at 15,000,000 Toman per card per
 * day, so a larger invoice could never be paid in one transfer.
 */
export const TCARTT_MAX_RIAL = 150_000_000n

/**
 * Tcartt (tcartt.com) is not a Shaparak gateway. The buyer transfers the
 * invoice's unique amount card-to-card to the merchant's card (registered in
 * the Tcartt panel, not here), and Tcartt marks the invoice paid when the
 * bank SMS reaches it. Confirmation can therefore come minutes after the
 * buyer returns, so the adapter is `pollable`: `reconcile()` keeps asking
 * Tcartt about pending invoices instead of expiring them blind.
 *
 * Amounts: OBH works in Rials, Tcartt in Toman (÷10). The buyer pays
 * `unique_amount_toman` (base + Tcartt fee + a few Toman to tell orders
 * apart); the sale amount is `base_price_toman`, which is what we verify.
 *
 * The callback body is never trusted: every callback (the buyer's return
 * and Tcartt's server POST) only triggers `GET /api/v1/invoices/{id}` with
 * our API key, and that answer decides.
 */

function readApiKey() {
  return process.env.TCARTT_API_KEY?.trim() || null
}

function readHost() {
  return (process.env.TCARTT_BASE_URL?.trim() || TCARTT_DEFAULT_HOST).replace(
    /\/+$/,
    ""
  )
}

function getApiKey() {
  const key = readApiKey()
  if (!key) {
    throw new PaymentProviderError(
      "TCARTT_CREDENTIALS_MISSING",
      "TCARTT_API_KEY is not configured in server environment variables."
    )
  }
  return key
}

export function getTcarttConfigStatus() {
  const key = readApiKey()
  return {
    providerCode: TCARTT_PROVIDER_CODE,
    providerName: TCARTT_PROVIDER_NAME,
    host: readHost(),
    liveConfigured: Boolean(key),
    apiKeyMasked: key
      ? key.length <= 8
        ? "****"
        : `${key.slice(0, 4)}******${key.slice(-4)}`
      : null,
  }
}

type TcarttInvoice = {
  ok?: boolean
  error?: string
  invoice_id?: number | string
  tracking_code?: string
  payment_url?: string
  status?: string
  base_price_toman?: number | string
  platform_fee_toman?: number | string
  unique_amount_toman?: number | string
  amount_toman?: number | string
  external_order_id?: string
  card_number?: string
  card_number_formatted?: string
  card_holder?: string
  bank_name?: string
  sheba?: string
  expires_at?: string
  paid_at?: string | null
}

async function tcarttRequest(
  method: "GET" | "POST",
  path: string,
  body?: unknown
) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), TCARTT_TIMEOUT_MS)
  try {
    const response = await fetch(`${readHost()}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${getApiKey()}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    const json = (await response
      .json()
      .catch(() => null)) as TcarttInvoice | null
    return { response, json }
  } finally {
    clearTimeout(timeout)
  }
}

function readString(value: unknown) {
  return value === undefined || value === null || value === ""
    ? null
    : String(value)
}

/** Whole Toman from the API → whole Rials as a digit string. */
function tomanToRial(value: unknown) {
  const text = readString(value)
  return text && /^\d+$/.test(text) ? (BigInt(text) * 10n).toString() : null
}

/** Tcartt sends naive Tehran-time timestamps (`2026-08-20T10:30:00`). */
function parseTehranTime(value: unknown) {
  const text = readString(value)
  if (!text) {
    return null
  }
  const withZone = /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}+03:30`
  const date = new Date(withZone)
  return Number.isNaN(date.getTime()) ? null : date
}

export const tcarttPaymentAdapter: PaymentGatewayAdapter = {
  code: TCARTT_PROVIDER_CODE,
  descriptor: {
    code: TCARTT_PROVIDER_CODE,
    name: TCARTT_PROVIDER_NAME,
    displayName: "کارت به کارت",
    description:
      "The buyer transfers the amount card-to-card; Tcartt confirms it from the bank SMS.",
    kind: "card",
    requiresCustomerMobile: false,
    minAmount: TCARTT_MIN_RIAL.toString(),
    maxAmount: TCARTT_MAX_RIAL.toString(),
  },
  pollable: true,

  isConfigured() {
    return Boolean(readApiKey())
  },

  async createCheckoutSession(
    input: CheckoutSessionInput
  ): Promise<CheckoutSession> {
    if (input.currency !== "IRR") {
      throw new PaymentProviderError(
        "CURRENCY_NOT_SUPPORTED",
        "OBH sends Tcartt amounts in IRR only."
      )
    }
    if (!/^[1-9]\d{0,17}$/.test(input.amount)) {
      throw new PaymentProviderError(
        "INVALID_AMOUNT",
        "Tcartt requires a whole Rial amount."
      )
    }
    const rial = BigInt(input.amount)
    if (rial % 10n !== 0n || rial < TCARTT_MIN_RIAL) {
      throw new PaymentProviderError(
        "INVALID_AMOUNT",
        "Tcartt works in whole Toman: the Rial amount must be a multiple of 10 and at least 10,000 R."
      )
    }

    if (rial > TCARTT_MAX_RIAL) {
      throw new PaymentProviderError(
        "AMOUNT_ABOVE_LIMIT",
        "Card-to-card transfers are capped at 15,000,000 Toman (150,000,000 R)."
      )
    }

    let result: Awaited<ReturnType<typeof tcarttRequest>>
    try {
      result = await tcarttRequest("POST", "/api/v1/invoices", {
        amount_toman: Number(rial / 10n),
        title: input.description.slice(0, 200) || input.serviceSlug,
        external_order_id: input.gatewayOrderId,
        buyer_ref: input.paymentReference,
        // The buyer returns through our callback so the payment is checked
        // before they land on the service; Tcartt's server POST comes to the
        // same URL.
        return_url: input.callbackUrl,
        callback_url: input.callbackUrl,
        expires_minutes: TCARTT_EXPIRES_MINUTES,
      })
    } catch (error) {
      if (error instanceof PaymentProviderError) {
        throw error
      }
      throw new PaymentProviderError(
        "TCARTT_NETWORK_ERROR",
        "Could not reach the Tcartt invoice endpoint."
      )
    }

    const { response, json } = result
    const invoiceId = readString(json?.invoice_id)
    if (!response.ok || !json?.ok || !invoiceId || !json.payment_url) {
      throw new PaymentProviderError(
        `TCARTT_HTTP_${response.status}`,
        json?.error || `Tcartt rejected the invoice (HTTP ${response.status}).`,
        response.status
      )
    }

    const expiresAt =
      parseTehranTime(json.expires_at) ??
      new Date(Date.now() + TCARTT_EXPIRES_MINUTES * 60_000)
    // Digits only; the formatted value carries direction marks (U+2066/9).
    const cardNumber = (
      readString(json.card_number) ??
      readString(json.card_number_formatted) ??
      ""
    ).replace(/\D/g, "")
    const amount = tomanToRial(json.unique_amount_toman)
    const transfer =
      cardNumber.length === 16 && amount
        ? {
            cardNumber,
            cardHolder: readString(json.card_holder),
            bankName: readString(json.bank_name),
            sheba: readString(json.sheba)?.replace(/\s/g, "") ?? null,
            amount,
            trackingCode: readString(json.tracking_code),
            expiresAt: expiresAt.toISOString(),
          }
        : undefined

    return {
      providerSessionId: invoiceId,
      providerReference: readString(json.tracking_code),
      checkoutUrl: json.payment_url,
      redirect: { method: "GET", url: json.payment_url, transfer },
      expiresAt,
      resultCode: response.status,
      resultMessage: `Tcartt invoice ${invoiceId} opened; buyer pays ${readString(json.unique_amount_toman) ?? "?"} Toman.`,
    }
  },

  async verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    const invoiceId =
      input.providerSessionId ?? readString(input.payload?.invoice_id)

    const base = { adapter: TCARTT_PROVIDER_CODE, invoiceId }
    const pending = (resultCode: number, resultMessage: string) =>
      ({
        status: "PENDING",
        providerReference: input.providerReference ?? invoiceId ?? "",
        traceNumber: null,
        maskedCardNumber: null,
        resultCode,
        resultMessage,
        verifiedAmount: null,
        verifiedOrderId: null,
        verifiedAt: null,
        failureReason: null,
        metadata: base,
      }) satisfies VerifyPaymentResult

    if (!invoiceId || !/^\d+$/.test(invoiceId)) {
      throw new PaymentProviderError(
        "TCARTT_INVOICE_MISSING",
        "Tcartt verify needs the invoice id."
      )
    }

    let result: Awaited<ReturnType<typeof tcarttRequest>>
    try {
      result = await tcarttRequest("GET", `/api/v1/invoices/${invoiceId}`)
    } catch (error) {
      if (error instanceof PaymentProviderError) {
        throw error
      }
      return pending(-1, "Could not reach Tcartt; will check again.")
    }

    const { response, json } = result
    if (!response.ok || !json) {
      // 404 / 401 / 5xx are not proof the buyer did not pay.
      return pending(
        response.status,
        json?.error || `Tcartt invoice lookup returned HTTP ${response.status}.`
      )
    }

    const status = readString(json.status)?.toLowerCase() ?? ""
    const trackingCode = readString(json.tracking_code)
    const reference = trackingCode ?? input.providerReference ?? invoiceId
    const orderId = readString(json.external_order_id)

    if (
      input.gatewayOrderId &&
      orderId !== null &&
      orderId !== input.gatewayOrderId
    ) {
      throw new PaymentProviderError(
        "TCARTT_ORDER_MISMATCH",
        `Tcartt invoice ${invoiceId} belongs to order ${orderId}, not ${input.gatewayOrderId}.`
      )
    }

    const metadata = {
      ...base,
      trackingCode,
      tcarttStatus: status,
      basePriceToman: readString(json.base_price_toman),
      platformFeeToman: readString(json.platform_fee_toman),
      paidAmountToman: readString(
        json.unique_amount_toman ?? json.amount_toman
      ),
      paidAt: readString(json.paid_at),
    }

    if (status === "paid") {
      const paidAt = parseTehranTime(json.paid_at) ?? new Date()
      return {
        status: "COMPLETED",
        providerReference: reference,
        traceNumber: trackingCode,
        maskedCardNumber: null,
        resultCode: 0,
        resultMessage: "Tcartt confirmed the card-to-card transfer.",
        // The sale amount; the buyer's extra Toman are the unique suffix
        // and Tcartt's fee, kept in metadata.
        verifiedAmount: tomanToRial(json.base_price_toman),
        verifiedOrderId: orderId,
        verifiedAt: paidAt,
        failureReason: null,
        metadata,
      }
    }

    if (status === "expired" || status === "cancelled") {
      const reason =
        status === "expired"
          ? "مهلت واریز کارت به کارت تمام شد."
          : "فاکتور کارت به کارت لغو شد."
      return {
        status: "FAILED",
        providerReference: reference,
        traceNumber: trackingCode,
        maskedCardNumber: null,
        resultCode: status === "expired" ? 2 : 3,
        resultMessage: reason,
        verifiedAmount: null,
        verifiedOrderId: orderId,
        verifiedAt: new Date(),
        failureReason: reason,
        metadata,
      }
    }

    return { ...pending(1, "Waiting for the card-to-card transfer."), metadata }
  },

  /**
   * Two requests reach the callback: the buyer's browser coming back
   * (`?invoice_id=…&status=…&tracking_code=…`) and Tcartt's signed JSON
   * POST (`event`, `invoice_id`, …). Both only lead to a verify.
   */
  parseCallback(payload) {
    const invoiceId = payload.invoice_id?.trim() || null
    const trackingCode = payload.tracking_code?.trim() || null
    return {
      sessionId: invoiceId,
      gatewayOrderId: null,
      outcome: "verify",
      resultCode: 0,
      resultText: "Tcartt callback received; checking the invoice.",
      providerReference: trackingCode,
      maskedCardNumber: null,
      payload: {
        invoice_id: invoiceId,
        tracking_code: trackingCode,
        status: payload.status?.trim() || null,
        event: payload.event?.trim() || null,
      },
    }
  },
}
