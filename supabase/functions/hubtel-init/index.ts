// Supabase Edge Functions run on Deno, not the app's browser/Node TypeScript runtime.
// @ts-expect-error Remote imports are resolved by the Supabase Edge runtime.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type InvoiceRecord = {
  invoice_code: string;
  amount_cents: number;
  currency: string;
  paid: boolean;
  deposit_paid: boolean;
  shipments?:
    | {
        code?: string;
        status?: string;
        clients?: {
          client_code?: string;
          full_name?: string;
          email?: string;
          phone?: string;
        } | null;
      }
    | Array<{
        code?: string;
        status?: string;
        clients?: {
          client_code?: string;
          full_name?: string;
          email?: string;
          phone?: string;
        } | null;
      }>;
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const hubtelApiId = Deno.env.get("HUBTEL_API_ID");
  const hubtelApiKey = Deno.env.get("HUBTEL_API_KEY");
  const merchantAccountNumber = Deno.env.get("HUBTEL_COLLECTION_ACCOUNT_NUMBER") ?? "2040393";
  const appUrl = trimTrailingSlash(Deno.env.get("APP_URL") ?? "https://www.voltcargoafrica.com");
  const functionBaseUrl = `${supabaseUrl}/functions/v1`;

  if (!hubtelApiId || !hubtelApiKey)
    return json({ error: "Hubtel API credentials are not configured" }, 500);

  const authHeader = req.headers.get("Authorization") ?? "";
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });
  const adminClient = createClient(supabaseUrl, serviceKey);

  const { invoice_code, payment_type = "full" } = await req.json().catch(() => ({
    invoice_code: null,
    payment_type: "full",
  }));
  if (!invoice_code || typeof invoice_code !== "string")
    return json({ error: "invoice_code is required" }, 400);

  const { data: invoice, error: invoiceError } = await userClient
    .from("invoices")
    .select(
      "invoice_code, amount_cents, currency, paid, deposit_paid, shipments(code, status, clients(client_code, full_name, email, phone))",
    )
    .eq("invoice_code", invoice_code.trim().toUpperCase())
    .maybeSingle<InvoiceRecord>();

  if (invoiceError) return json({ error: invoiceError.message }, 400);
  if (!invoice) return json({ error: "Invoice not found or not accessible" }, 404);
  if (payment_type === "deposit" && (invoice.deposit_paid || invoice.paid))
    return json({ error: "The 50% deposit is already paid" }, 400);
  if (payment_type !== "deposit" && invoice.paid)
    return json({ error: "Invoice is already paid" }, 400);
  if (invoice.currency !== "USD")
    return json({ error: "Only USD invoices can be converted to Hubtel GHS checkout" }, 400);

  const shipment = Array.isArray(invoice.shipments) ? invoice.shipments[0] : invoice.shipments;
  const client = Array.isArray(shipment?.clients) ? shipment?.clients[0] : shipment?.clients;
  if (
    payment_type === "deposit" &&
    !["in_transit", "port_gh", "cleared", "ghana_warehouse", "out_for_delivery"].includes(
      shipment?.status ?? "",
    )
  ) {
    return json({ error: "The 50% deposit becomes payable once the shipment is in transit." }, 400);
  }
  const exchangeRate = await getUsdToGhsRate(adminClient).catch((error) => {
    return error instanceof Error ? error.message : "Could not load exchange rate";
  });
  if (typeof exchangeRate === "string") return json({ error: exchangeRate }, 400);
  const usdAmount =
    payment_type === "deposit" ? invoice.amount_cents / 200 : invoice.amount_cents / 100;
  const ghsAmount = roundMoney(usdAmount * exchangeRate);
  const clientReference = buildClientReference(invoice.invoice_code, payment_type);
  const description = sanitizeHubtelDescription(
    `VoltCargo ${payment_type === "deposit" ? "50 percent deposit" : "invoice"} ${invoice.invoice_code} for shipment ${shipment?.code ?? "cargo"}`,
  );
  const authorization = btoa(`${hubtelApiId}:${hubtelApiKey}`);

  const response = await fetch("https://payproxyapi.hubtel.com/items/initiate", {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Basic ${authorization}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      totalAmount: ghsAmount,
      description,
      callbackUrl: `${functionBaseUrl}/hubtel-callback`,
      returnUrl: `${appUrl}/dashboard#invoices`,
      merchantAccountNumber,
      cancellationUrl: `${appUrl}/dashboard#invoices`,
      clientReference,
      payeeName: client?.full_name,
      payeeEmail: client?.email,
    }),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.responseCode !== "0000" || !payload?.data?.checkoutUrl) {
    const providerMessage =
      payload?.message ??
      payload?.responseMessage ??
      payload?.statusDescription ??
      payload?.status ??
      "Hubtel checkout initialization failed";
    return json({ error: providerMessage, provider_response: payload }, 400);
  }

  const { error: updateError } = await adminClient
    .from("invoices")
    .update({
      hubtel_client_reference: clientReference,
      hubtel_checkout_id: payload.data.checkoutId,
      hubtel_amount_ghs_cents: Math.round(ghsAmount * 100),
      hubtel_exchange_rate: exchangeRate,
    })
    .eq("invoice_code", invoice.invoice_code);

  if (updateError) return json({ error: updateError.message }, 500);

  return json({
    checkout_url: payload.data.checkoutUrl,
    checkout_direct_url: payload.data.checkoutDirectUrl,
    checkout_id: payload.data.checkoutId,
    client_reference: clientReference,
    amount_ghs: ghsAmount,
    exchange_rate: exchangeRate,
  });
});

async function getUsdToGhsRate(adminClient: ReturnType<typeof createClient>) {
  const { data, error } = await adminClient
    .from("exchange_rates")
    .select("rate")
    .eq("base_currency", "USD")
    .eq("quote_currency", "GHS")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(error.message);

  const rate = Number(data?.rate);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error("VoltCargo USD to GHS rate has not been set by admin.");
  }

  return rate;
}

function buildClientReference(invoiceCode: string, paymentType: string) {
  const cleanInvoiceCode = invoiceCode.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 22);
  return `${paymentType === "deposit" ? "DEP" : "INV"}-${cleanInvoiceCode}-${Date.now().toString(36).slice(-8)}`.slice(
    0,
    32,
  );
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

function sanitizeHubtelDescription(value: string) {
  return value
    .replace(/[^a-zA-Z0-9 ._-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function trimTrailingSlash(value: string) {
  return value.replace(/\/$/, "");
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
