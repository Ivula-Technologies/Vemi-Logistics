"use client";
import { useState } from "react";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Copies a ready-made message, for pasting into WhatsApp or Facebook groups. */
export function CopyText({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return <Button type="button" variant="outline" size="sm" onClick={async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { window.prompt(label, text); }
  }}><Copy className="mr-2 h-4 w-4" />{copied ? "Copied" : label}</Button>;
}
