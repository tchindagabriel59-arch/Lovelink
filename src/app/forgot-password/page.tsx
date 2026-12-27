"use client";

import { useState } from "react";
import Link from "next/link";

export default function ForgotPasswordPage() {
  const [identifier, setIdentifier] = useState("");
  const [sent, setSent] = useState<"email" | "support" | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError("");

    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Une erreur est survenue.");

      setSent(data.method);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col justify-center items-center px-4 bg-gradient-to-b from-pink-50 to-white">
      <div className="w-full max-w-md bg-white rounded-3xl p-8 shadow-xl border border-pink-100">
        <div className="text-center mb-6">
          <h1 className="text-2xl font-bold text-gray-900">Mot de passe oublié ?</h1>
          <p className="text-sm text-gray-500 mt-2">
            Entre ton e-mail pour recevoir un lien, ou ton numéro pour contacter le support.
          </p>
        </div>

        {error && (
          <div className="p-3 mb-4 text-sm text-red-600 bg-red-50 rounded-xl border border-red-200">
            {error}
          </div>
        )}

        {sent === "email" && (
          <p className="p-3 mb-4 text-sm text-emerald-700 bg-emerald-50 rounded-xl border border-emerald-200">
            Si un compte existe avec cet e-mail, un lien vient de t&apos;être envoyé. Pense à vérifier les spams.
          </p>
        )}
        {sent === "support" && (
          <p className="p-3 mb-4 text-sm text-emerald-700 bg-emerald-50 rounded-xl border border-emerald-200">
            Pour un compte créé avec un numéro,{" "}
            <a
              className="font-bold underline"
              href={`https://wa.me/221787533626?text=${encodeURIComponent("Bonjour, j'ai oublié mon mot de passe LoveLink. Mon numéro : " + identifier)}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              écris au support sur WhatsApp
            </a>
            .
          </p>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Numéro WhatsApp ou E-mail
            </label>
            <input
              type="text"
              required
              placeholder="Ex: 651387914 ou email@gmail.com"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:ring-2 focus:ring-pink-500 outline-none transition"
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3.5 bg-gradient-to-r from-pink-500 to-rose-600 hover:from-pink-600 hover:to-rose-700 text-white font-semibold rounded-xl shadow-lg shadow-pink-200 transition duration-200 disabled:opacity-50"
          >
            {loading ? "Vérification..." : "Continuer"}
          </button>
        </form>

        <div className="text-center mt-6">
          <Link href="/login" className="text-sm font-medium text-pink-600 hover:underline">
            Retour à la connexion
          </Link>
        </div>
      </div>
    </div>
  );
}
