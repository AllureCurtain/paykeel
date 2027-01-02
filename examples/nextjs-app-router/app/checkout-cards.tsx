"use client";

import { useEffect, useState } from "react";

interface ProductCard {
  sku: string;
  name: string;
  paymentType: string;
  formattedPrice: string;
}

interface ChannelOption {
  key: string;
  provider: string;
}

export function CheckoutCards({ products }: { products: ProductCard[] }) {
  const [message, setMessage] = useState("");
  const [qrCode, setQrCode] = useState<{ orderId: string; url: string }>();
  const [busySku, setBusySku] = useState<string>();
  const [channels, setChannels] = useState<ChannelOption[]>([]);
  const [channel, setChannel] = useState("");
  const [channelsLoaded, setChannelsLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    async function loadChannels() {
      try {
        const response = await fetch("/api/channels", { cache: "no-store" });
        if (!response.ok) return;
        const data = (await response.json()) as { channels?: ChannelOption[] };
        if (!active) return;
        const available = Array.isArray(data.channels) ? data.channels : [];
        setChannels(available);
        if (available.length > 0) {
          setChannel((current) =>
            available.some((item) => item.key === current) ? current : available[0]!.key,
          );
        }
      } catch {
        // Leave channels empty; UI will inform the user below.
      } finally {
        if (active) setChannelsLoaded(true);
      }
    }
    void loadChannels();
    return () => {
      active = false;
    };
  }, []);

  async function startCheckout(sku: string): Promise<void> {
    setBusySku(sku);
    setMessage("");
    setQrCode(undefined);
    try {
      const response = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sku, channel }),
      });
      if (response.status === 401) {
        setMessage("Please sign in first before starting checkout.");
        return;
      }
      const result = (await response.json()) as {
        orderId?: string;
        checkoutUrl?: string;
        error?: string;
        qrCodeUrl?: string;
      };
      if (!response.ok) throw new Error(result.error ?? "Checkout could not be created.");
      if (result.checkoutUrl) {
        window.location.assign(result.checkoutUrl);
      } else if (result.qrCodeUrl) {
        setQrCode({
          orderId: result.orderId ?? "",
          url: result.qrCodeUrl,
        });
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Checkout failed.");
    } finally {
      setBusySku(undefined);
    }
  }

  return (
    <>
      {products.map((product) => (
        <article
          key={product.sku}
          style={{
            background: "white",
            border: "1px solid #e2e3dc",
            borderRadius: 12,
            padding: 20,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <h2 style={{ fontSize: 20, margin: "0 0 6px" }}>{product.name}</h2>
            <span style={{ fontSize: 18, fontWeight: 600 }}>{product.formattedPrice}</span>
          </div>
          <p style={{ color: "#697064", margin: 0 }}>
            {product.paymentType === "subscription"
              ? "Recurring subscription"
              : "One-time purchase"}
          </p>
          <button
            onClick={() => void startCheckout(product.sku)}
            style={{
              background: "#253c2c",
              border: 0,
              borderRadius: 7,
              color: "white",
              cursor: busySku !== undefined || !channel ? "not-allowed" : "pointer",
              marginTop: 16,
              opacity: busySku !== undefined || !channel ? 0.65 : 1,
              padding: "10px 14px",
            }}
            disabled={busySku !== undefined || !channel}
            type="button"
          >
            {busySku === product.sku ? "Starting…" : "Start checkout"}
          </button>
        </article>
      ))}
      <label style={{ color: "#60665d", display: "grid", gap: 8 }}>
        Payment channel
        <select
          disabled={!channelsLoaded || channels.length === 0}
          onChange={(event) => setChannel(event.target.value)}
          value={channel}
        >
          {channels.length === 0 ? (
            <option value="">
              {channelsLoaded ? "No configured channels" : "Loading channels…"}
            </option>
          ) : (
            channels.map((item) => (
              <option key={item.key} value={item.key}>
                {item.key === item.provider ? item.key : `${item.key} (${item.provider})`}
              </option>
            ))
          )}
        </select>
      </label>
      {qrCode && (
        <div
          role="status"
          style={{
            background: "white",
            border: "1px solid #e2e3dc",
            borderRadius: 12,
            padding: 16,
            overflowWrap: "anywhere",
          }}
        >
          <p style={{ margin: "0 0 8px", fontWeight: 600 }}>Scan payment QR / URI</p>
          <code style={{ display: "block", fontSize: 13 }}>{qrCode.url}</code>
          {qrCode.orderId && (
            <p style={{ margin: "10px 0 0" }}>
              <a href={`/checkout/return?orderId=${encodeURIComponent(qrCode.orderId)}`}>
                Check order status
              </a>
            </p>
          )}
        </div>
      )}
      {message && (
        <p role="status" style={{ color: "#60665d", overflowWrap: "anywhere" }}>
          {message}
        </p>
      )}
    </>
  );
}
