import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";
import { createAdminClient, AdminClientConfigError } from "@/lib/supabase/admin";
import { formatNiChotDay } from "@/lib/productDimension";

/**
 * Mini Catalogue -> CRM inventory sync (V1, Product Owner locked spec,
 * 2026-09-29): a read-only, machine-credentialled integration surface for
 * Mini Catalogue's server-side sync job to poll. Not part of the staff
 * RBAC system (requirePermission) - there is no logged-in staff member on
 * the other end, so auth here is a single shared bearer token instead.
 *
 * The 200 body is a top-level JSON array (no wrapper object).
 *
 * COMPLETE OR NOTHING: the database API returns at most "Max rows" (1,000) rows per read and says nothing when it cuts a list. The products are
 * therefore read in pages (by product_code, which is unique) and the number read is compared with the database's own count. The verified number is
 * sent as X-Total-Count; if the two still differ after a second read (products added or removed meanwhile) the answer is 503, never a short list.
 *
 * Whitelisted projection only (selected explicitly by name): product_code / product_name / status (the V1 contract) plus four ADDITIVE
 * enrichment fields, always present, null when the CRM has no value:
 *   dimensions  "Ni-Chột-Dày" in mm ("54.5-9.4-6.6"), built from dimension_ni_mm / dimension_chot_mm / dimension_day_mm ONLY when all
 *               three are present - otherwise null (never a partial string, never inferred, no decimal point ever inserted)
 *   color       products.color, verbatim
 *   jade_grade  products.jade_grade, verbatim (Mini Catalogue maps it to its Chủng)
 *   sale_price  products.sale_price, the product SELLING price in VND, verbatim (null when the CRM has none). Product Owner decision
 *               (CRM Data Review): price is now CRM-owned for CRM-linked Catalogue products. cost_price is NEVER exposed.
 * Never cost_price, supplier, location, salesperson, source, notes, or any
 * other internal column - selected explicitly by name, never `select("*")`.
 * `status` is passed through verbatim, unvalidated: Mini Catalogue's own
 * sync is responsible for mapping/rejecting unknown status values, not
 * this endpoint.
 */

type ProductRow = {
  product_code: string;
  product_name: string;
  status: string;
  dimension_ni_mm: number | null;
  dimension_chot_mm: number | null;
  dimension_day_mm: number | null;
  color: string | null;
  jade_grade: string | null;
  sale_price: number | null;
};

const COLUMNS = "product_code, product_name, status, dimension_ni_mm, dimension_chot_mm, dimension_day_mm, color, jade_grade, sale_price";
const PAGE_SIZE = 1000;
const READ_ATTEMPTS = 2;

/** Every product, or why not. Reads until an EMPTY page, so it does not depend on what "Max rows" is set to. */
async function readAllProducts(client: SupabaseClient): Promise<{ rows: ProductRow[] } | { error: string; status: number }> {
  for (let attempt = 1; ; attempt++) {
    const rows: ProductRow[] = [];
    for (;;) {
      const all = client.from("products").select(COLUMNS);
      const page = rows.length === 0 ? all : all.gt("product_code", rows[rows.length - 1].product_code);
      const { data, error } = await page.order("product_code", { ascending: true }).limit(PAGE_SIZE).returns<ProductRow[]>();
      if (error) return { error: "Could not read products", status: 500 };
      if (!data || data.length === 0) break;
      rows.push(...data);
    }
    const { count, error } = await client.from("products").select("product_code", { count: "exact", head: true });
    if (error || count === null) return { error: "Could not count products", status: 500 };
    if (count === rows.length) return { rows };
    if (attempt >= READ_ATTEMPTS) return { error: "The product list changed while it was read", status: 503 };
  }
}

function tokenMatches(presented: string, expected: string): boolean {
  const presentedBuf = Buffer.from(presented);
  const expectedBuf = Buffer.from(expected);
  if (presentedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(presentedBuf, expectedBuf);
}

export async function GET(request: NextRequest) {
  const expectedToken = process.env.CATALOGUE_SYNC_TOKEN;
  if (!expectedToken) {
    // Fail closed: an unconfigured token must never be treated as "no auth required".
    return NextResponse.json({ error: "CATALOGUE_SYNC_TOKEN is not configured" }, { status: 500 });
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const [scheme, presented] = authHeader.split(" ");
  if (scheme !== "Bearer" || !presented || !tokenMatches(presented, expectedToken)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let client;
  try {
    client = createAdminClient();
  } catch (err) {
    if (err instanceof AdminClientConfigError) {
      return NextResponse.json({ error: "Sync source is not configured" }, { status: 500 });
    }
    throw err;
  }

  const read = await readAllProducts(client);
  if ("error" in read) {
    return NextResponse.json({ error: read.error }, { status: read.status, headers: { "Cache-Control": "no-store" } });
  }

  return NextResponse.json(
    read.rows.map((p) => ({
      product_code: p.product_code,
      product_name: p.product_name,
      status: p.status,
      dimensions: formatNiChotDay(p.dimension_ni_mm, p.dimension_chot_mm, p.dimension_day_mm),
      color: p.color ?? null,
      jade_grade: p.jade_grade ?? null,
      sale_price: p.sale_price ?? null,
    })),
    { headers: { "Cache-Control": "no-store", "X-Total-Count": String(read.rows.length) } },
  );
}
