// Read-only WooCommerce Store API integration.
//
// This WordPress site exposes its REST API through query-based routes
// (`/?rest_route=...`) rather than the usual `/wp-json/...` path, so every
// request below is built against that base. The Store API is public and
// requires no credentials — nothing secret is stored in this project.
//
// Every request is cached via Next.js's fetch data cache
// (`next: { revalidate: 300 }`), so WordPress is hit at most once per five
// minutes per unique query, no matter how many requests this app serves in
// between.
//
// This file is READ-ONLY: it only ever issues GET requests against the
// public `/wc/store/v1/products` and `/wc/store/v1/products/categories`
// endpoints. It does not create orders, touch the cart, or write anything
// back to WooCommerce.

import sanitizeHtml from "sanitize-html";
import { decode as decodeHtml } from "he";
import {
  PRODUCT_IMAGE_FALLBACK,
  type Product,
  type ProductAttribute,
  type ProductCategoryData,
  type ProductImage,
  type StockStatus,
} from "./product";

const STORE_URL = (process.env.WOOCOMMERCE_STORE_URL ?? "https://nagsbeautysupply.com").replace(/\/+$/, "");
const STORE_API_PATH = "/wc/store/v1";
const REVALIDATE_SECONDS = 300;

/** Thrown for any WooCommerce request failure. Carries a message that is always safe to show to a customer — technical detail is logged separately, never included here. */
export class WooCommerceApiError extends Error {
  constructor(message = "We couldn't load products right now. Please try again shortly.") {
    super(message);
    this.name = "WooCommerceApiError";
  }
}

// ---------------------------------------------------------------------------
// Raw WooCommerce Store API types (as returned over the wire)
// ---------------------------------------------------------------------------

export interface WooCommercePrice {
  price: string;
  regular_price: string;
  sale_price: string;
  price_range: { min_amount: string; max_amount: string } | null;
  currency_code: string;
  currency_symbol: string;
  currency_minor_unit: number;
  currency_decimal_separator: string;
  currency_thousand_separator: string;
  currency_prefix: string;
  currency_suffix: string;
}

export interface WooCommerceImage {
  id: number;
  src: string;
  thumbnail: string;
  srcset: string;
  sizes: string;
  name: string;
  alt: string;
}

export interface WooCommerceTermRef {
  id: number;
  name: string;
  slug: string;
  link?: string;
}

export interface WooCommerceAttributeTerm {
  id: number;
  name: string;
  slug: string;
}

export interface WooCommerceAttribute {
  id: number;
  name: string;
  taxonomy?: string;
  has_variations?: boolean;
  terms: WooCommerceAttributeTerm[];
}

export interface WooCommerceVariationRef {
  id: number;
  attributes: { name: string; value: string }[];
}

export interface StockAvailability {
  text: string;
  class: string;
}

/**
 * WooCommerce's own computed add-to-cart quantity constraints — the same
 * numbers its own Add to Cart button enforces. `maximum` is the field to
 * trust for a stock ceiling: confirmed against the live store, it equals
 * the real remaining quantity for a stock-managed product (e.g. 10, 2) and
 * reports 9999 — WooCommerce's "no meaningful cap" sentinel — for a
 * product that isn't stock-quantity-managed. See resolveStockQuantity().
 */
export interface WooCommerceAddToCart {
  minimum: number;
  maximum: number;
  multiple_of: number;
}

export interface WooCommerceProduct {
  id: number;
  name: string;
  slug: string;
  parent: number;
  type: string;
  variation: string;
  permalink: string;
  sku: string;
  short_description: string;
  description: string;
  on_sale: boolean;
  prices: WooCommercePrice;
  price_html: string;
  average_rating: string;
  review_count: number;
  images: WooCommerceImage[];
  categories: WooCommerceTermRef[];
  tags: WooCommerceTermRef[];
  brands?: WooCommerceTermRef[];
  attributes: WooCommerceAttribute[];
  variations: WooCommerceVariationRef[];
  has_options: boolean;
  is_purchasable: boolean;
  is_in_stock: boolean;
  is_on_backorder: boolean;
  low_stock_remaining: number | null;
  stock_availability: StockAvailability;
  sold_individually: boolean;
  add_to_cart?: WooCommerceAddToCart;
}

export interface WooCommerceCategory {
  id: number;
  name: string;
  slug: string;
  description: string;
  parent: number;
  count: number;
  image: WooCommerceImage | null;
  permalink: string;
}

// ---------------------------------------------------------------------------
// HTML / entity helpers
// ---------------------------------------------------------------------------

/** WordPress content commonly contains named (&amp;) and numeric (&#8217;) entities — decode both to real characters for plain-text display. */
function decodeEntities(text: string): string {
  return decodeHtml(text ?? "");
}

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    "p", "br", "strong", "b", "em", "i", "u", "s", "span",
    "ul", "ol", "li", "h3", "h4", "h5", "blockquote", "a", "img", "table", "thead", "tbody", "tr", "th", "td",
  ],
  allowedAttributes: {
    a: ["href", "target", "rel"],
    img: ["src", "alt", "width", "height"],
    span: ["style"],
  },
  allowedStyles: {
    span: { color: [/^#[0-9a-fA-F]{3,6}$/] },
  },
  allowedSchemes: ["http", "https"],
  transformTags: {
    a: sanitizeHtml.simpleTransform("a", { target: "_blank", rel: "noopener noreferrer" }),
  },
};

/** Sanitizes WooCommerce/WordPress description HTML to a safe subset, suitable for dangerouslySetInnerHTML. */
function sanitizeDescriptionHtml(html: string): string {
  if (!html) return "";
  return sanitizeHtml(html, SANITIZE_OPTIONS).trim();
}

/** Strips all markup and decodes entities, producing plain text for card blurbs and <meta description>. */
function toPlainText(html: string): string {
  if (!html) return "";
  const textOnly = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} });
  return decodeEntities(textOnly).replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Price / stock formatting
// ---------------------------------------------------------------------------

/**
 * Formats a WooCommerce Store API price using its own `currency_minor_unit`
 * and separators, instead of assuming two decimal places or US formatting.
 * `{ price: "1295", currency_minor_unit: 2, currency_prefix: "$", currency_suffix: "", currency_code: "CAD" }`
 * becomes `"$12.95 CAD"`.
 */
export function formatWooPrice(prices: WooCommercePrice, minorAmount: string = prices.price): string {
  const minorUnit = Number.isFinite(prices.currency_minor_unit) ? prices.currency_minor_unit : 2;
  const cents = Number.parseInt(minorAmount, 10);
  const amount = Number.isFinite(cents) ? cents / 10 ** minorUnit : 0;

  const fixed = amount.toFixed(minorUnit);
  const [wholePart, fractionPart] = fixed.split(".");
  const withThousands = wholePart.replace(/\B(?=(\d{3})+(?!\d))/g, prices.currency_thousand_separator || ",");
  const numeric = fractionPart ? `${withThousands}${prices.currency_decimal_separator || "."}${fractionPart}` : withThousands;

  const amountDisplay = `${prices.currency_prefix ?? ""}${numeric}${prices.currency_suffix ?? ""}`;
  return prices.currency_code ? `${amountDisplay} ${prices.currency_code}` : amountDisplay;
}

function mapStockStatus(raw: Pick<WooCommerceProduct, "is_in_stock" | "is_on_backorder">): StockStatus {
  if (!raw.is_in_stock && raw.is_on_backorder) return "backorder";
  if (!raw.is_in_stock) return "out-of-stock";
  return "in-stock";
}

/**
 * WooCommerce reports 9999 in `add_to_cart.maximum` for a product with no
 * real ceiling to enforce (not stock-quantity-managed) — confirmed against
 * the live store's own unmanaged-stock products. Treated as "no known
 * limit", never as a real cap of 9999.
 */
const UNLIMITED_ADD_TO_CART_MAX = 9999;

/**
 * The real maximum purchasable quantity for a product, when WooCommerce
 * knows one. `add_to_cart.maximum` is WooCommerce's own computed ceiling —
 * the same number its own Add to Cart button enforces, already accounting
 * for manage_stock, the configured low-stock threshold, and backorder
 * rules — so it's used directly rather than re-deriving a limit from
 * `low_stock_remaining` (which is null for most in-stock products; it's
 * only populated once stock drops to the low-stock threshold — verified
 * against the live store, e.g. a product with 10 in stock reports
 * low_stock_remaining: null but add_to_cart.maximum: 10). Returns
 * undefined — never an invented number — whenever WooCommerce itself
 * reports no meaningful cap, so an unmanaged-stock product stays
 * uncapped exactly as WooCommerce intends.
 */
function resolveStockQuantity(raw: WooCommerceProduct): number | undefined {
  const max = raw.add_to_cart?.maximum;
  if (typeof max === "number" && Number.isFinite(max) && max >= 0 && max < UNLIMITED_ADD_TO_CART_MAX) {
    return max;
  }
  // Defensive fallback only — add_to_cart is a standard Store API field and
  // has been present on every product checked, but if it's ever missing,
  // low_stock_remaining is the next-best real (not invented) signal.
  return raw.low_stock_remaining ?? undefined;
}

const CONTACT_FOR_PRICE = "Contact for price";

/** A zero/empty/invalid price is a WooCommerce data problem, not a real $0 price — the Store API has no separate "this product is legitimately free" flag, so any non-positive price is treated as unset. */
function isValidPriceAmount(minorAmount: string | undefined): boolean {
  if (!minorAmount) return false;
  const cents = Number.parseInt(minorAmount, 10);
  return Number.isFinite(cents) && cents > 0;
}

// ---------------------------------------------------------------------------
// Zero/missing-price report — an in-memory log (resets on server restart)
// of every product WooCommerce returned with no usable price, so it can be
// reviewed and corrected in WooCommerce Admin. Not persisted to disk/DB;
// see getZeroPriceReport().
// ---------------------------------------------------------------------------

export interface ZeroPriceEntry {
  id: string;
  slug: string;
  name: string;
  rawPrice: string;
  firstSeen: string;
}

const zeroPriceReport = new Map<string, ZeroPriceEntry>();

function recordZeroPrice(raw: WooCommerceProduct, name: string, rawPrice: string) {
  const id = String(raw.id);
  if (!zeroPriceReport.has(id)) {
    zeroPriceReport.set(id, { id, slug: raw.slug, name, rawPrice, firstSeen: new Date().toISOString() });
  }
  if (process.env.NODE_ENV !== "production") {
    console.warn(`[woocommerce] product has no valid price — id=${id} name="${name}" rawPrice="${rawPrice}"`);
  }
}

/** Every product encountered so far with a zero/empty/invalid price. Read-only snapshot. */
export function getZeroPriceReport(): ZeroPriceEntry[] {
  return [...zeroPriceReport.values()];
}

// ---------------------------------------------------------------------------
// Mapping: raw WooCommerce shapes -> this app's Product / category view models
// ---------------------------------------------------------------------------

/** Returns null (rather than a broken ProductImage) for an image entry with no usable src — e.g. `<Image src={undefined}>` throws, so a malformed entry must be filtered out, not passed through. */
function mapImage(image: WooCommerceImage, fallbackAlt: string): ProductImage | null {
  if (!image?.src) return null;
  return { src: image.src, alt: decodeEntities(image.alt) || fallbackAlt };
}

function mapAttribute(attribute: WooCommerceAttribute): ProductAttribute {
  return {
    name: decodeEntities(attribute?.name ?? ""),
    options: (attribute?.terms ?? []).map((term) => decodeEntities(term.name)),
  };
}

// The WooCommerce Store API has always returned well-formed arrays for
// every field below in production use (verified against the live catalogue),
// but it's an external, uncontrolled data source — a transient upstream
// hiccup (rate limiting, a caching/security plugin, a malformed edit in
// WooCommerce Admin) could still return `null`/omit a field for a single
// product without the whole request failing. `?? []` here means one
// malformed product degrades gracefully instead of throwing out of a
// Server Component render.
export function mapWooProductToProduct(raw: WooCommerceProduct): Product {
  const name = decodeEntities(raw.name);
  const images = (raw.images ?? []).map((img) => mapImage(img, name)).filter((img): img is ProductImage => img !== null);
  const [image, ...gallery] = images.length > 0 ? images : [PRODUCT_IMAGE_FALLBACK];
  const rawCategories = raw.categories ?? [];
  const rawTags = raw.tags ?? [];
  const rawBrands = raw.brands ?? [];
  const rawAttributes = raw.attributes ?? [];
  const categories = rawCategories.map((c) => decodeEntities(c.name));
  const reviewCount = raw.review_count ?? 0;

  // A missing/malformed `prices` object would make every price-dependent
  // field below throw — an empty-string amount is treated as invalid by
  // isValidPriceAmount(), which is exactly the safe "unknown price" state.
  const prices: WooCommercePrice = raw.prices ?? {
    price: "",
    regular_price: "",
    sale_price: "",
    price_range: null,
    currency_code: "",
    currency_symbol: "",
    currency_minor_unit: 2,
    currency_decimal_separator: ".",
    currency_thousand_separator: ",",
    currency_prefix: "",
    currency_suffix: "",
  };
  const hasValidPrice = isValidPriceAmount(prices.regular_price);
  if (!hasValidPrice) recordZeroPrice(raw, name, prices.regular_price);
  const hasValidSalePrice = Boolean(raw.on_sale) && isValidPriceAmount(prices.price);

  return {
    id: String(raw.id),
    slug: raw.slug,
    sku: raw.sku || "",
    name,
    type: raw.type === "variable" ? "variable" : "simple",
    permalink: raw.permalink,
    image,
    gallery: gallery.length > 0 ? gallery : undefined,
    price: hasValidPrice ? formatWooPrice(prices, prices.regular_price) : CONTACT_FOR_PRICE,
    salePrice: hasValidSalePrice ? formatWooPrice(prices, prices.price) : undefined,
    hasValidPrice,
    category: categories[0] ?? "",
    primaryCategorySlug: rawCategories[0]?.slug,
    categories: categories.length > 0 ? categories : undefined,
    tags: rawTags.length > 0 ? rawTags.map((t) => decodeEntities(t.name)) : undefined,
    brands: rawBrands.length > 0 ? rawBrands.map((b) => decodeEntities(b.name)) : undefined,
    attributes: rawAttributes.length > 0 ? rawAttributes.map(mapAttribute) : undefined,
    // This catalogue currently contains no variable products; variation
    // pricing/stock isn't exposed on the list/single product payload, so
    // selectors render from `attributes` and this stays unpopulated.
    variations: undefined,
    hasOptions: raw.has_options,
    isPurchasable: raw.is_purchasable,
    shortDescription: toPlainText(raw.short_description),
    shortDescriptionHtml: raw.short_description ? sanitizeDescriptionHtml(raw.short_description) : undefined,
    description: raw.description ? toPlainText(raw.description) : undefined,
    descriptionHtml: raw.description ? sanitizeDescriptionHtml(raw.description) : undefined,
    stockStatus: mapStockStatus(raw),
    stockQuantity: resolveStockQuantity(raw),
    stockMessage: raw.stock_availability?.text ? decodeEntities(raw.stock_availability.text) : undefined,
    reviews: reviewCount > 0 ? { count: reviewCount, averageRating: Number.parseFloat(raw.average_rating) || 0 } : undefined,
  };
}

// ---------------------------------------------------------------------------
// Temporary GlyMed exclusion — hides GlyMed products storefront-wide until
// the business receives brand authorization. WooCommerce product
// status/catalog visibility is the primary control (see the client-facing
// restore instructions in the audit report); this is a defensive second
// layer so a stale/cached Store API response can never surface a GlyMed
// product here. Case-insensitive; matches on name, category, tags, and
// brand. Remove this block (and its two call sites below) once the brand
// authorization is confirmed and WooCommerce visibility has been restored.
// ---------------------------------------------------------------------------

const GLYMED_PATTERN = /glymed/i;

function isGlyMedProduct(product: Pick<Product, "name" | "category" | "categories" | "tags" | "brands">): boolean {
  const haystack = [product.name, product.category, ...(product.categories ?? []), ...(product.tags ?? []), ...(product.brands ?? [])];
  return haystack.some((value) => Boolean(value) && GLYMED_PATTERN.test(value));
}

/**
 * Filters GlyMed products out of a mapped product list. Note: `total`/
 * `totalPages` from `getProducts` come from WooCommerce's response headers
 * for the *unfiltered* query, so a page containing GlyMed products may
 * render fewer cards than its stated per-page count — cosmetic only, and
 * resolved once GlyMed products are hidden at the WooCommerce level instead.
 */
function excludeGlyMed(products: Product[]): Product[] {
  return products.filter((product) => !isGlyMedProduct(product));
}

export function mapWooCategoryToCategoryData(raw: WooCommerceCategory): ProductCategoryData {
  return {
    id: String(raw.id),
    slug: raw.slug,
    name: decodeEntities(raw.name),
    parentId: raw.parent ? String(raw.parent) : null,
    count: raw.count,
    image: (raw.image ? mapImage(raw.image, decodeEntities(raw.name)) : null) ?? PRODUCT_IMAGE_FALLBACK,
    description: raw.description ? toPlainText(raw.description) : undefined,
  };
}

// ---------------------------------------------------------------------------
// Low-level request helper
// ---------------------------------------------------------------------------

interface WooResponse<T> {
  data: T;
  total: number;
  totalPages: number;
}

async function wooRequest<T>(route: string, params: Record<string, string | number | string[] | undefined>): Promise<WooResponse<T>> {
  const url = new URL(`${STORE_URL}/`);
  const search = new URLSearchParams();
  search.set("rest_route", `${STORE_API_PATH}${route}`);

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(`${key}[]`, item);
    } else {
      search.set(key, String(value));
    }
  }
  url.search = search.toString();

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
      next: { revalidate: REVALIDATE_SECONDS },
    });
  } catch (error) {
    console.error("[woocommerce] network error requesting", url.toString(), error);
    throw new WooCommerceApiError();
  }

  if (!response.ok) {
    console.error("[woocommerce] non-OK response", response.status, url.toString());
    throw new WooCommerceApiError();
  }

  let data: T;
  try {
    data = (await response.json()) as T;
  } catch (error) {
    console.error("[woocommerce] failed to parse JSON from", url.toString(), error);
    throw new WooCommerceApiError();
  }

  const total = Number.parseInt(response.headers.get("x-wp-total") ?? "", 10);
  const totalPages = Number.parseInt(response.headers.get("x-wp-totalpages") ?? "", 10);
  const count = Array.isArray(data) ? data.length : 0;

  return {
    data,
    total: Number.isFinite(total) ? total : count,
    totalPages: Number.isFinite(totalPages) ? totalPages : 1,
  };
}

/**
 * WooCommerce Store API list endpoints are expected to return a JSON array
 * — but a transient upstream problem (rate limiting, a caching/security
 * plugin, a PHP error page, WordPress maintenance mode) can still respond
 * with HTTP 200 and a non-array body (an error object, or nothing usable).
 * Calling `.map()` on that unchecked would throw a raw TypeError straight
 * out of a Server Component's render — which is exactly the failure mode
 * this guards against, converting it into the same safe WooCommerceApiError
 * every other failure path already produces, so it's handled by the
 * existing error.tsx boundaries instead of crashing the render.
 */
function asProductArray(data: unknown, context: string): WooCommerceProduct[] {
  if (!Array.isArray(data)) {
    console.error(`[woocommerce] expected an array of products from ${context}, got:`, typeof data, data);
    throw new WooCommerceApiError();
  }
  // Drop any individual entry that isn't a usable object (e.g. a stray
  // null) rather than letting the whole page fail for one bad item.
  return data.filter((item): item is WooCommerceProduct => Boolean(item) && typeof item === "object");
}

function asCategoryArray(data: unknown, context: string): WooCommerceCategory[] {
  if (!Array.isArray(data)) {
    console.error(`[woocommerce] expected an array of categories from ${context}, got:`, typeof data, data);
    throw new WooCommerceApiError();
  }
  return data.filter((item): item is WooCommerceCategory => Boolean(item) && typeof item === "object");
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type ProductOrderBy = "date" | "price" | "rating" | "popularity" | "title" | "menu_order";
export type SortOrder = "asc" | "desc";
export type ApiStockStatus = "instock" | "outofstock" | "onbackorder";

export interface GetProductsParams {
  page?: number;
  perPage?: number;
  search?: string;
  /** WooCommerce category term ID (not slug) — resolve via getProductCategoryBySlug first. */
  category?: string;
  orderby?: ProductOrderBy;
  order?: SortOrder;
  stockStatus?: ApiStockStatus | ApiStockStatus[];
}

export interface ProductListResult {
  products: Product[];
  total: number;
  totalPages: number;
  page: number;
  perPage: number;
}

const DEFAULT_PER_PAGE = 24;

/** Maps this app's `?sort=` URL values (see ProductSort) onto Store API orderby/order. */
export function resolveSort(sort: string | null | undefined): { orderby?: ProductOrderBy; order?: SortOrder } {
  switch (sort) {
    case "newest":
      return { orderby: "date", order: "desc" };
    case "price-asc":
      return { orderby: "price", order: "asc" };
    case "price-desc":
      return { orderby: "price", order: "desc" };
    case "rating":
      return { orderby: "rating", order: "desc" };
    case "popularity":
      return { orderby: "popularity", order: "desc" };
    case "name-asc":
      return { orderby: "title", order: "asc" };
    default:
      return {};
  }
}

/** Maps this app's `?stock=` URL values (see ProductFilters) onto Store API stock_status values. */
export function resolveStockStatus(values: string[]): ApiStockStatus[] | undefined {
  const mapped = values
    .map((v) => (v === "in-stock" ? "instock" : v === "backorder" ? "onbackorder" : v === "out-of-stock" ? "outofstock" : null))
    .filter((v): v is ApiStockStatus => v !== null);
  return mapped.length > 0 ? mapped : undefined;
}

/** Fetches a page of published products, optionally filtered/sorted/searched. */
export async function getProducts(params: GetProductsParams = {}): Promise<ProductListResult> {
  const page = Math.max(1, params.page ?? 1);
  const perPage = params.perPage ?? DEFAULT_PER_PAGE;

  const { data, total, totalPages } = await wooRequest<WooCommerceProduct[]>("/products", {
    page,
    per_page: perPage,
    search: params.search,
    category: params.category,
    orderby: params.orderby,
    order: params.order,
    stock_status: params.stockStatus,
  });

  const products = excludeGlyMed(asProductArray(data, "getProducts").map(mapWooProductToProduct));
  return { products, total, totalPages, page, perPage };
}

/** Fetches a single product by its exact slug, or null if no product matches (including a temporarily-hidden GlyMed product — see isGlyMedProduct). */
export async function getProductBySlug(slug: string): Promise<Product | null> {
  const { data } = await wooRequest<WooCommerceProduct[]>("/products", { slug, per_page: 1 });
  const raw = asProductArray(data, "getProductBySlug")[0];
  if (!raw) return null;
  const product = mapWooProductToProduct(raw);
  return isGlyMedProduct(product) ? null : product;
}

/** Fetches every product category (33 total on this store), including parent/child relationships. */
export async function getProductCategories(): Promise<ProductCategoryData[]> {
  const { data } = await wooRequest<WooCommerceCategory[]>("/products/categories", {
    per_page: 100,
    orderby: "name",
    order: "asc",
  });
  return asCategoryArray(data, "getProductCategories").map(mapWooCategoryToCategoryData);
}

/** Fetches only the top-level (no parent) categories, for primary shop navigation. */
export async function getTopLevelCategories(): Promise<ProductCategoryData[]> {
  const categories = await getProductCategories();
  return categories.filter((c) => c.parentId === null);
}

export async function getProductCategoryBySlug(slug: string): Promise<ProductCategoryData | null> {
  const categories = await getProductCategories();
  return categories.find((c) => c.slug === slug) ?? null;
}

/**
 * Fetches products in a category by slug. The Store API's `category` filter
 * already includes descendant subcategories when given a parent term ID
 * (verified against the live store), so parent/child relationships are
 * preserved without extra requests.
 */
export async function getProductsByCategory(
  categorySlug: string,
  params: Omit<GetProductsParams, "category"> = {}
): Promise<ProductListResult & { category: ProductCategoryData | null }> {
  const category = await getProductCategoryBySlug(categorySlug);
  if (!category) {
    return { products: [], total: 0, totalPages: 1, page: params.page ?? 1, perPage: params.perPage ?? DEFAULT_PER_PAGE, category: null };
  }
  const result = await getProducts({ ...params, category: category.id });
  return { ...result, category };
}

/** Searches products by name/content. */
export async function searchProducts(query: string, params: Omit<GetProductsParams, "search"> = {}): Promise<ProductListResult> {
  const trimmed = query.trim();
  if (!trimmed) return { products: [], total: 0, totalPages: 1, page: params.page ?? 1, perPage: params.perPage ?? DEFAULT_PER_PAGE };
  return getProducts({ ...params, search: trimmed });
}

/**
 * Fetches WooCommerce's related products for a given product ID.
 *
 * Related products are an optional extra on the product page, so any failure
 * here returns [] instead of throwing. This matters in practice: the Store
 * API answers `related=<id>` with HTTP 404 ("The related product ID is
 * invalid or the product is not visible") for products WooCommerce doesn't
 * consider catalog-visible — e.g. a newly created product, or one whose
 * catalog visibility is "hidden"/"search" — even though the same product
 * loads fine by slug. Letting that 404 propagate turned the whole product
 * page into a 500 (seen with product 21369).
 */
export async function getRelatedProducts(productId: string, limit = 4): Promise<Product[]> {
  try {
    const { data } = await wooRequest<WooCommerceProduct[]>("/products", { related: productId, per_page: limit });
    return excludeGlyMed(asProductArray(data, "getRelatedProducts").map(mapWooProductToProduct));
  } catch (error) {
    console.warn(`[woocommerce] related products unavailable for product ${productId}; rendering without them.`, error instanceof Error ? error.message : error);
    return [];
  }
}

/**
 * Fetches specific products by WooCommerce ID, via the Store API's
 * `include` parameter. Used to resolve locally-stored wishlist/compare IDs
 * back to real product data. IDs that no longer exist (deleted/unpublished)
 * are simply omitted from the result — WooCommerce doesn't error for them —
 * so callers can diff the returned IDs against the requested ones to find
 * stale entries worth pruning from storage.
 */
export async function getProductsByIds(ids: string[]): Promise<Product[]> {
  // Capped well above any real wishlist/compare list (compare is capped at
  // 4; wishlists are realistically dozens at most) as a defensive limit
  // against a malformed or abusive `ids` query value.
  const MAX_IDS = 100;
  const cleanIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, MAX_IDS);
  if (cleanIds.length === 0) return [];
  const { data } = await wooRequest<WooCommerceProduct[]>("/products", {
    include: cleanIds.join(","),
    per_page: cleanIds.length,
  });
  return excludeGlyMed(asProductArray(data, "getProductsByIds").map(mapWooProductToProduct));
}
