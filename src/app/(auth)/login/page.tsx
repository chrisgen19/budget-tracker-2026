"use client";

import { Suspense, useState } from "react";
import { signIn } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { safeCallbackPath } from "@/lib/safe-callback";
import { loginSchema, type LoginInput } from "@/lib/validations";
import { LogIn, Eye, EyeOff, Wallet, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { motion } from "framer-motion";

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const verified = searchParams.get("verified") === "true";
  const reset = searchParams.get("reset") === "true";
  const tokenError = searchParams.get("error");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState(
    tokenError === "invalid-token"
      ? "Invalid or expired verification link. Please request a new one."
      : tokenError === "missing-token"
        ? "Verification link is missing. Please request a new one."
        : ""
  );

  const {
    register,
    handleSubmit,
    getValues,
    formState: { errors, isSubmitting },
  } = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
  });

  const onSubmit = async (data: LoginInput) => {
    setError("");

    const result = await signIn("credentials", {
      email: data.email,
      password: data.password,
      redirect: false,
    });

    if (result?.error) {
      setError(result.error);
    } else {
      router.push(safeCallbackPath(searchParams.get("callbackUrl"), window.location.origin));
      router.refresh();
    }
  };

  const isUnverifiedError = error === "Please verify your email before logging in";

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, ease: "easeOut" }}
    >
      {/* Logo */}
      <div className="text-center mb-8">
        <motion.div
          className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-amber text-white shadow-soft-md mb-4"
          initial={{ scale: 0.5, rotate: -10 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={{ delay: 0.1, type: "spring", stiffness: 200 }}
        >
          <Wallet className="w-8 h-8" />
        </motion.div>
        <h1 className="font-serif text-3xl text-warm-700">Budget Tracker</h1>
        <p className="text-warm-400 mt-1">Welcome back! Sign in to continue.</p>
      </div>

      {/* Form Card */}
      <div className="card p-8 grain-overlay">
        {/* method="post" only matters before hydration, when the browser submits the form itself.
            Its default is GET, which would put the password in the URL, and from there in history
            and the server's access log. Once hydrated, handleSubmit prevents the native submit. */}
        <form method="post" onSubmit={handleSubmit(onSubmit)} className="space-y-5">
          {/* Success banners */}
          {verified && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              className="bg-income-light border border-income/20 text-income-dark px-4 py-3 rounded-xl text-sm flex items-center gap-2"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              Email verified successfully! You can now sign in.
            </motion.div>
          )}

          {reset && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              className="bg-income-light border border-income/20 text-income-dark px-4 py-3 rounded-xl text-sm flex items-center gap-2"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              Password reset successfully! Sign in with your new password.
            </motion.div>
          )}

          {/* Error banner */}
          {error && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              className="bg-expense-light border border-expense/20 text-expense-dark px-4 py-3 rounded-xl text-sm"
            >
              <p>{error}</p>
              {isUnverifiedError && (
                <Link
                  href={`/verify-email?email=${encodeURIComponent(getValues("email") || "")}`}
                  className="text-amber hover:text-amber-dark font-medium underline mt-1 inline-block"
                >
                  Resend verification email
                </Link>
              )}
            </motion.div>
          )}

          <div>
            <label className="block text-sm font-medium text-warm-600 mb-1.5">
              Email
            </label>
            <input
              type="email"
              {...register("email")}
              className="w-full px-4 py-3 rounded-xl border border-cream-300 bg-cream-50/50 text-warm-700 placeholder:text-warm-300 focus:outline-none focus:ring-2 focus:ring-amber/30 focus:border-amber transition-all"
              placeholder="you@example.com"
            />
            {errors.email && (
              <p className="text-expense text-sm mt-1">{errors.email.message}</p>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="block text-sm font-medium text-warm-600">
                Password
              </label>
              <Link
                href="/forgot-password"
                className="text-sm text-amber hover:text-amber-dark font-medium transition-colors"
              >
                Forgot password?
              </Link>
            </div>
            <div className="relative">
              <input
                type={showPassword ? "text" : "password"}
                {...register("password")}
                className="w-full px-4 py-3 pr-12 rounded-xl border border-cream-300 bg-cream-50/50 text-warm-700 placeholder:text-warm-300 focus:outline-none focus:ring-2 focus:ring-amber/30 focus:border-amber transition-all"
                placeholder="Enter your password"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-warm-300 hover:text-warm-500 transition-colors"
              >
                {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
              </button>
            </div>
            {errors.password && (
              <p className="text-expense text-sm mt-1">{errors.password.message}</p>
            )}
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full bg-amber hover:bg-amber-dark text-white font-medium py-3 rounded-xl transition-all duration-200 shadow-soft hover:shadow-soft-md disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {isSubmitting ? (
              <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <>
                <LogIn className="w-5 h-5" />
                Sign In
              </>
            )}
          </button>
        </form>

        <p className="text-center text-sm text-warm-400 mt-6">
          Don&apos;t have an account?{" "}
          <Link
            href="/register"
            className="text-amber hover:text-amber-dark font-medium transition-colors"
          >
            Create one
          </Link>
        </p>
      </div>
    </motion.div>
  );
}
