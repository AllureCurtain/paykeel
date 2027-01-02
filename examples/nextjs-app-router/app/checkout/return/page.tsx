"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

interface OrderStatus {
  orderId: string;
  status: string;
  entitlementExpiresAt?: string;
}

function getStatusMessage(status: string): string {
  switch (status) {
    case "succeeded":
      return "Payment confirmed.";
    case "failed":
      return "Payment failed. Please return and try again.";
    case "closed":
      return "This checkout session was closed or expired.";
    case "refunded":
      return "This order has been refunded.";
    case "partially_refunded":
      return "This order has been partially refunded.";
    default:
      return "Payment is still being confirmed...";
  }
}

function CheckoutReturnContent() {
  const searchParams = useSearchParams();
  const orderId = searchParams.get("orderId");
  const [order, setOrder] = useState<OrderStatus>();
  const [message, setMessage] = useState("Checking payment status...");

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function check() {
      if (!orderId) {
        if (active) setMessage("The return URL is missing its order ID.");
        return;
      }
      try {
        const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
          cache: "no-store",
        });
        if (!active) return;
        if (!response.ok) {
          setMessage(
            response.status === 401
              ? "Sign in before checking this order."
              : "Order status is unavailable.",
          );
          return;
        }
        const result = (await response.json()) as OrderStatus;
        if (!active) return;
        setOrder(result);
        setMessage(getStatusMessage(result.status));
        if (result.status === "pending") {
          timer = setTimeout(check, 2500);
        }
      } catch {
        if (active) setMessage("Unable to check order status right now.");
      }
    }

    void check();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [orderId]);

  return (
    <main style={{ margin: "0 auto", maxWidth: 640, padding: "80px 24px" }}>
      <h1>Checkout status</h1>
      <p>{message}</p>
      {order && (
        <p>
          Order {order.orderId} · {order.status}
        </p>
      )}
      {order?.entitlementExpiresAt && (
        <p>Access through {new Date(order.entitlementExpiresAt).toLocaleString()}</p>
      )}
      <p>Your access changes only after the signed provider webhook settles the order.</p>
    </main>
  );
}

export default function CheckoutReturnPage() {
  return (
    <Suspense
      fallback={
        <main style={{ margin: "0 auto", maxWidth: 640, padding: "80px 24px" }}>
          <h1>Checkout status</h1>
          <p>Checking payment status...</p>
        </main>
      }
    >
      <CheckoutReturnContent />
    </Suspense>
  );
}
