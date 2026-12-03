"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { LogOut } from "lucide-react";
export function LogoutButton({ admin = false, variant = "icon" }: { admin?: boolean; variant?: "icon" | "text" }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function logout() {
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/auth/logout", { method: "POST", cache: "no-store" });
      if (!response.ok) throw new Error("Unable to log out. Please try again.");
      try { window.localStorage.removeItem("astra_pending_wishlist"); } catch { /* Storage may be unavailable. */ }
      router.replace(admin ? "/admin/login" : "/login");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to log out. Please try again.");
      setLoading(false);
    }
  }

  return <span className={variant === "text" ? "logout-control" : undefined}>
    <button type="button" className={variant === "text" ? "button button-dark logout-text-button" : undefined}
      aria-label={variant === "icon" ? (loading ? "Logging out…" : "Sign out") : undefined}
      disabled={loading} onClick={() => void logout()}>
      <LogOut size={16} />{variant === "text" ? (loading ? "Logging out…" : "Log out") : null}
    </button>
    {error && <span className="form-error logout-error" role="alert">{error}</span>}
  </span>;
}
