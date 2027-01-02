import { formatMoney } from "paykeel";
import { PRODUCT_CATALOG } from "../lib/paykeel";
import { CheckoutCards } from "./checkout-cards";

export default function HomePage() {
  const showDevSignIn = process.env.NODE_ENV !== "production";

  return (
    <main style={{ margin: "0 auto", maxWidth: 760, padding: "64px 24px" }}>
      <p style={{ color: "#697064", fontSize: 13, letterSpacing: 2, textTransform: "uppercase" }}>
        Paykeel billing example
      </p>
      <h1 style={{ fontSize: 42, letterSpacing: -1.5, marginBottom: 12 }}>
        A complete checkout path
      </h1>
      <p style={{ color: "#60665d", lineHeight: 1.65, maxWidth: 590 }}>
        The API routes use a signed demo session cookie, persist pending orders in PostgreSQL, and
        update payment and entitlement state from verified webhooks.
      </p>
      {showDevSignIn && (
        <form action="/api/dev/session" method="post" style={{ marginTop: 18 }}>
          <button
            style={{
              background: "#d9e4d7",
              border: 0,
              borderRadius: 7,
              cursor: "pointer",
              padding: "9px 12px",
            }}
            type="submit"
          >
            Sign in as local demo user
          </button>
        </form>
      )}
      <section style={{ display: "grid", gap: 14, marginTop: 32 }}>
        <CheckoutCards
          products={Object.values(PRODUCT_CATALOG).map((product) => ({
            sku: product.sku,
            name: product.name,
            paymentType: product.paymentType,
            formattedPrice: formatMoney(product.money),
          }))}
        />
      </section>
    </main>
  );
}
