import "server-only"

import type { Prisma } from "@/lib/generated/prisma/client"
import { getDb } from "@/lib/db/client"

type GatewayDefinition = {
  name: string
  description: string
  institution: string
}

/**
 * Gateways services can settle through. They are reference data for the
 * books only: OBH never talks to a bank. Each service owns its own terminal
 * and credentials (`@obhco/pay`), so every service gets its own settlement
 * account per gateway and environment.
 */
const GATEWAYS: Record<string, GatewayDefinition> = {
  sadad: {
    name: "Sadad (Bank Melli Iran)",
    description:
      "Sadad (Bank Melli Iran) Internet Payment Gateway. Full payment with Shetab bank cards.",
    institution: "Bank Melli Iran — Sadad IPG",
  },
  zarinpal: {
    name: "Zarinpal",
    description: "Zarinpal payment gateway. Full payment with Shetab bank cards.",
    institution: "Zarinpal",
  },
  mellat: {
    name: "Mellat (Behpardakht)",
    description:
      "Bank Mellat Behpardakht Internet Payment Gateway. Full payment with Shetab bank cards.",
    institution: "Bank Mellat — Behpardakht IPG",
  },
  digipay: {
    name: "Digipay (Installments / BNPL)",
    description:
      "Digipay Unified Payment Gateway. Installment (BNPL/credit), wallet, and card purchases.",
    institution: "Digipay UPG",
  },
  cardtransfer: {
    name: "Card to card (bank SMS)",
    description:
      "Card-to-card transfers to the company card, confirmed by the service itself from the bank's deposit SMS (Kavenegar webhook). The buyer pays a unique amount a few Toman under the price; the amount reported is what was transferred.",
    institution: "Bank transfer (Shetab card-to-card)",
  },
  tcartt: {
    name: "Tcartt (card-to-card)",
    description:
      "Card-to-card transfers to the company card, confirmed by Tcartt from the bank SMS. The buyer also pays Tcartt's fee and a few Toman that tell orders apart; the amount reported is the sale price.",
    institution: "Tcartt (tcartt.com)",
  },
  bazaar: {
    name: "Cafe Bazaar (in-app purchases)",
    description:
      "Cafe Bazaar in-app purchases. Bazaar sells to the buyer and settles the developer share plus its VAT monthly; the amount reported is that share with VAT, not the buyer's price.",
    institution: "Cafe Bazaar (آوای همراه هوشمند هزاردستان)",
  },
}

/**
 * Marketplaces that sell to the buyer themselves. A service sells to the
 * marketplace instead and invoices it once a month by hand (Bazaar: one
 * type-1 invoice for the month's developer share, by the 21st), so their
 * sales count for VAT and revenue but never get a per-sale tax invoice.
 */
export const MARKETPLACE_GATEWAYS = ["bazaar"]

/** Payments not sold through a marketplace (see `MARKETPLACE_GATEWAYS`). */
export const notMarketplaceSale = {
  NOT: { provider: { is: { code: { in: MARKETPLACE_GATEWAYS } } } },
} satisfies Prisma.PaymentWhereInput

export function isKnownGateway(code: string) {
  return code in GATEWAYS
}

/**
 * Returns the provider row and the settlement account that holds one
 * service's money at that gateway, creating both on first use.
 */
export async function ensureServiceProviderAccount(input: {
  serviceId: string
  serviceName: string
  gateway: string
  environment: "TEST" | "LIVE"
}) {
  const definition = GATEWAYS[input.gateway]
  const db = getDb()

  const provider = await db.paymentProvider.upsert({
    where: { code: input.gateway },
    update: { isActive: true },
    create: {
      code: input.gateway,
      name: definition?.name ?? input.gateway,
      description: definition?.description ?? null,
      isActive: true,
    },
  })

  const existing = await db.financialAccount.findFirst({
    where: {
      kind: "PROVIDER",
      providerId: provider.id,
      serviceId: input.serviceId,
      environment: input.environment,
    },
  })

  if (existing) {
    return { provider, account: existing }
  }

  const label = input.environment === "LIVE" ? "Live" : "Test"
  const account = await db.financialAccount.create({
    data: {
      name: `${provider.name} — ${input.serviceName} (${label})`,
      kind: "PROVIDER",
      providerId: provider.id,
      serviceId: input.serviceId,
      environment: input.environment,
      institution: definition?.institution ?? provider.name,
      currency: "IRR",
      openingBalance: 0,
      isActive: true,
      notes: `Settlement account for ${input.serviceName}'s own ${provider.name} terminal. Created automatically from the service's finance reports.`,
    },
  })

  return { provider, account }
}
