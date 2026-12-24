// Product detail data layer: regression tests for the product page 500 on
// newly created products (WooCommerce product 21369,
// qa-test-sale-item-do-not-purchase). The Store API returned the product
// fine by slug, but answered `related=21369` with a 404, and that error
// took down the whole page. The WooCommerce Store API is replaced by a
// fetch mock here; no live store data is read or written.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.WOOCOMMERCE_STORE_URL = "https://store.example.test";

type Responder = (url: URL) => Response;
let respond: Responder = () => Response.json([]);
const requested: URL[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== "store.example.test") return realFetch(input, init);
  requested.push(url);
  return respond(url);
}) as typeof fetch;

const { getProductBySlug, getRelatedProducts, mapWooProductToProduct, WooCommerceApiError } = await import("../lib/woocommerce");

const PRICES = {
  price: "800",
  regular_price: "1000",
  sale_price: "800",
  price_range: null,
  currency_code: "CAD",
  currency_symbol: "$",
  currency_minor_unit: 2,
  currency_decimal_separator: ".",
  currency_thousand_separator: ",",
  currency_prefix: "$",
  currency_suffix: "",
};

/** Shape of the live Store API response for product 21369 (trimmed to fields the app reads). */
function qaSaleProduct(overrides: Record<string, unknown> = {}) {
  return {
    id: 21369,
    name: "QA Test Sale Item &#8211; Do Not Purchase",
    slug: "qa-test-sale-item-do-not-purchase",
    parent: 0,
    type: "simple",
    variation: "",
    permalink: "https://nagsbeautysupply.com/product/qa-test-sale-item-do-not-purchase/",
    sku: "",
    short_description: "",
    description: "",
    on_sale: true,
    prices: PRICES,
    price_html: "",
    average_rating: "0",
    review_count: 0,
    images: [],
    categories: [{ id: 1358, name: "Waxing", slug: "waxing" }],
    tags: [],
    brands: [],
    attributes: [],
    variations: [],
    has_options: false,
    is_purchasable: true,
    is_in_stock: true,
    is_on_backorder: false,
    low_stock_remaining: null,
    stock_availability: { text: "", class: "in-stock" },
    sold_individually: false,
    add_to_cart: { minimum: 1, maximum: 9999, multiple_of: 1 },
    ...overrides,
  };
}

const RELATED_NOT_VISIBLE = () =>
  Response.json(
    { code: "woocommerce_rest_product_not_found", message: "The related product ID is invalid or the product is not visible.", data: { status: 404 } },
    { status: 404 }
  );

beforeEach(() => {
  requested.length = 0;
  respond = () => Response.json([]);
});

test("getRelatedProducts returns [] when WooCommerce 404s the related lookup (new / hidden product)", async () => {
  respond = (url) => (url.searchParams.has("related") ? RELATED_NOT_VISIBLE() : Response.json([]));
  const related = await getRelatedProducts("21369", 4);
  assert.deepEqual(related, []);
  assert.equal(requested[0]?.searchParams.get("related"), "21369");
});

test("getRelatedProducts returns [] on network failure or a non-array body", async () => {
  respond = () => {
    throw new TypeError("fetch failed");
  };
  assert.deepEqual(await getRelatedProducts("21369"), []);
  respond = () => Response.json({ code: "rest_error" });
  assert.deepEqual(await getRelatedProducts("21369"), []);
});

test("getRelatedProducts still returns real related products when available", async () => {
  respond = () => Response.json([qaSaleProduct({ id: 21172, slug: "10-blades-10-pack", name: "10 Blades", on_sale: false })]);
  const related = await getRelatedProducts("21369");
  assert.deepEqual(related.map((p) => p.slug), ["10-blades-10-pack"]);
});

test("the main product lookup still surfaces real failures (not silently 404)", async () => {
  respond = () => new Response("Service Unavailable", { status: 503 });
  await assert.rejects(getProductBySlug("qa-test-sale-item-do-not-purchase"), WooCommerceApiError);
});

test("product 21369 (new, simple, on sale, no image, no SKU) loads and maps correctly", async () => {
  respond = (url) => (url.searchParams.get("slug") === "qa-test-sale-item-do-not-purchase" ? Response.json([qaSaleProduct()]) : Response.json([]));
  const product = await getProductBySlug("qa-test-sale-item-do-not-purchase");
  assert.ok(product);
  assert.equal(product.id, "21369");
  assert.equal(product.name, "QA Test Sale Item – Do Not Purchase");
  assert.equal(product.type, "simple");
  assert.equal(product.price, "$10.00 CAD");
  assert.equal(product.salePrice, "$8.00 CAD");
  assert.equal(product.hasValidPrice, true);
  assert.equal(product.image.src, "/product-placeholder.svg");
  assert.equal(product.gallery, undefined);
  assert.equal(product.stockStatus, "in-stock");
  assert.equal(product.stockQuantity, undefined);
  assert.equal(product.category, "Waxing");
  assert.equal(product.primaryCategorySlug, "waxing");
});

test("an unknown slug resolves to null (page renders not-found, not 500)", async () => {
  assert.equal(await getProductBySlug("does-not-exist"), null);
});

test("regular-price-only product has no salePrice; sale with invalid amount is ignored", () => {
  const regular = mapWooProductToProduct(qaSaleProduct({ on_sale: false, prices: { ...PRICES, price: "1000", sale_price: "1000" } }) as never);
  assert.equal(regular.price, "$10.00 CAD");
  assert.equal(regular.salePrice, undefined);

  const badSale = mapWooProductToProduct(qaSaleProduct({ prices: { ...PRICES, price: "0", sale_price: "0" } }) as never);
  assert.equal(badSale.price, "$10.00 CAD");
  assert.equal(badSale.salePrice, undefined);

  const noPrice = mapWooProductToProduct(qaSaleProduct({ on_sale: false, prices: { ...PRICES, price: "", regular_price: "", sale_price: "" } }) as never);
  assert.equal(noPrice.hasValidPrice, false);
  assert.equal(noPrice.price, "Contact for price");
});

test("variable product (price range, variation refs, attributes) maps without throwing", () => {
  const variable = mapWooProductToProduct(
    qaSaleProduct({
      type: "variable",
      has_options: true,
      on_sale: true,
      prices: { ...PRICES, price: "800", regular_price: "1000", sale_price: "800", price_range: { min_amount: "800", max_amount: "1500" } },
      attributes: [{ id: 1, name: "Size", has_variations: true, terms: [{ id: 2, name: "50ml", slug: "50ml" }, { id: 3, name: "100ml", slug: "100ml" }] }],
      variations: [
        { id: 30001, attributes: [{ name: "Size", value: "50ml" }] },
        { id: 30002, attributes: [{ name: "Size", value: "100ml" }] },
      ],
    }) as never
  );
  assert.equal(variable.type, "variable");
  assert.equal(variable.hasOptions, true);
  assert.deepEqual(variable.attributes, [{ name: "Size", options: ["50ml", "100ml"] }]);
  assert.equal(variable.price, "$10.00 CAD");
});

test("malformed product fields (null arrays, missing prices) don't throw", () => {
  const product = mapWooProductToProduct(
    qaSaleProduct({ images: null, categories: null, tags: null, attributes: null, prices: undefined, stock_availability: null }) as never
  );
  assert.equal(product.hasValidPrice, false);
  assert.equal(product.image.src, "/product-placeholder.svg");
  assert.equal(product.category, "");
});
