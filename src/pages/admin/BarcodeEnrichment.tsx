import { useState, useRef } from "react";
import { Navigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { ShopHeader } from "@/components/ShopHeader";
import { Button } from "@/components/ui/button";
import { useCustomer, getCustomerRole } from "@/contexts/CustomerContext";
import { useOwnerPinContext } from "@/contexts/OwnerPinContext";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { CheckCircle2, XCircle, AlertTriangle, HelpCircle, Copy, RotateCcw, FileUp } from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────────────────

type RowStatus = "update" | "skip_has_barcode" | "skip_dup_barcode" | "unmatched";

interface PreviewRow {
  csvName: string;
  csvBarcode: string;
  status: RowStatus;
  productId?: string;
  productName?: string;
  existingBarcode?: string;
  note: string;
}

interface DbProduct {
  id: string;
  name: string;
  barcode: string | null;
}

interface ApplyStats {
  updated: number;
  failed: number;
  failedRows: PreviewRow[];
}

// ─── CSV parser ───────────────────────────────────────────────────────────────

function parseCSV(text: string): Array<{ name: string; barcode: string }> {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  const rows: Array<{ name: string; barcode: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    // Handle both quoted and unquoted CSV fields
    const parts = lines[i]
      .split(",")
      .map((p) => p.trim().replace(/^["']|["']$/g, ""));

    if (parts.length < 2) continue;

    const name = parts[0].trim();
    const barcode = parts[1].trim();

    // Skip header row
    if (
      i === 0 &&
      (name.toLowerCase() === "name" ||
        name.toLowerCase() === "product name" ||
        name.toLowerCase() === "product")
    )
      continue;

    if (!name || !barcode) continue;
    rows.push({ name, barcode });
  }

  return rows;
}

// ─── Status metadata ──────────────────────────────────────────────────────────

const STATUS_META: Record<RowStatus, { label: string; color: string; icon: React.ReactNode }> = {
  update:           { label: "Will update",         color: "text-green-700 bg-green-50 border-green-200",   icon: <CheckCircle2 className="w-4 h-4 text-green-600" /> },
  skip_has_barcode: { label: "Already has barcode",  color: "text-amber-700 bg-amber-50 border-amber-200",   icon: <AlertTriangle className="w-4 h-4 text-amber-500" /> },
  skip_dup_barcode: { label: "Duplicate barcode",    color: "text-red-700 bg-red-50 border-red-200",         icon: <XCircle className="w-4 h-4 text-red-500" /> },
  unmatched:        { label: "No product match",     color: "text-slate-600 bg-slate-50 border-slate-200",   icon: <HelpCircle className="w-4 h-4 text-slate-400" /> },
};

// ─── Component ────────────────────────────────────────────────────────────────

type Phase = "input" | "preview" | "applying" | "done";

const BarcodeEnrichment = () => {
  const { customer } = useCustomer();
  const { requireOwnerPin } = useOwnerPinContext();

  // Owner / is_admin only
  const role = getCustomerRole(customer);
  if (role !== "owner" && customer?.is_admin !== true) {
    return <Navigate to="/admin" replace />;
  }

  const [csvText, setCsvText]     = useState("");
  const [phase, setPhase]         = useState<Phase>("input");
  const [preview, setPreview]     = useState<PreviewRow[]>([]);
  const [rollbackSql, setRollback] = useState("");
  const [stats, setStats]         = useState<ApplyStats | null>(null);
  const [loading, setLoading]     = useState(false);
  const fileInputRef              = useRef<HTMLInputElement>(null);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = ev.target?.result as string;
      setCsvText(text ?? "");
      toast.success(`Loaded ${file.name}`);
    };
    reader.readAsText(file);
    // reset so the same file can be re-selected if needed
    e.target.value = "";
  };

  // ── Dry-run ────────────────────────────────────────────────────────────────

  const handlePreview = async () => {
    const csvRows = parseCSV(csvText);
    if (csvRows.length === 0) {
      toast.error("No valid rows found. CSV must have two columns: name, barcode");
      return;
    }

    setLoading(true);
    try {
      const { data, error } = await supabase
        .from("products")
        .select("id, name, barcode");

      if (error || !data) throw new Error(error?.message ?? "Failed to fetch products");

      const dbProducts = data as DbProduct[];

      // name (lowercase) → product
      const nameMap = new Map<string, DbProduct>();
      // barcode → product_id (for collision check against DB)
      const dbBarcodeMap = new Map<string, string>();

      for (const p of dbProducts) {
        nameMap.set(p.name.trim().toLowerCase(), p);
        if (p.barcode?.trim()) dbBarcodeMap.set(p.barcode.trim(), p.id);
      }

      // Track first occurrence of each barcode in the CSV to catch intra-CSV duplicates
      const csvBarcodeFirst = new Map<string, number>();
      csvRows.forEach(({ barcode }, i) => {
        if (!csvBarcodeFirst.has(barcode)) csvBarcodeFirst.set(barcode, i);
      });

      const rows: PreviewRow[] = csvRows.map(({ name, barcode }, i) => {
        const product = nameMap.get(name.trim().toLowerCase());

        if (!product) {
          return { csvName: name, csvBarcode: barcode, status: "unmatched", note: "No product found with this exact name" };
        }

        if (product.barcode?.trim()) {
          return {
            csvName: name, csvBarcode: barcode,
            status: "skip_has_barcode",
            productId: product.id, productName: product.name,
            existingBarcode: product.barcode,
            note: `Already has barcode ${product.barcode} — not overwritten`,
          };
        }

        // Barcode already in DB on a different product
        const dbConflict = dbBarcodeMap.get(barcode.trim());
        if (dbConflict && dbConflict !== product.id) {
          return {
            csvName: name, csvBarcode: barcode,
            status: "skip_dup_barcode",
            productId: product.id, productName: product.name,
            note: `Barcode ${barcode} is already assigned to another product in the database`,
          };
        }

        // Barcode appears more than once in the CSV — honour only the first occurrence
        if (csvBarcodeFirst.get(barcode) !== i) {
          return {
            csvName: name, csvBarcode: barcode,
            status: "skip_dup_barcode",
            productId: product.id, productName: product.name,
            note: `Barcode ${barcode} appears multiple times in your CSV — skipped after first occurrence`,
          };
        }

        return {
          csvName: name, csvBarcode: barcode,
          status: "update",
          productId: product.id, productName: product.name,
          note: `Will set barcode → ${barcode}`,
        };
      });

      setPreview(rows);
      setPhase("preview");
    } catch (err: any) {
      toast.error(err.message ?? "Unexpected error during preview");
    } finally {
      setLoading(false);
    }
  };

  // ── Apply ──────────────────────────────────────────────────────────────────

  const handleApply = async () => {
    const toUpdate = preview.filter((r) => r.status === "update");
    if (toUpdate.length === 0) {
      toast("Nothing to update — all rows were skipped.");
      return;
    }

    const ok = await requireOwnerPin(`Apply barcode enrichment (${toUpdate.length} products)`);
    if (!ok) return;

    // Generate rollback SQL from the IDs we're about to touch — before any write
    const rollback = [
      "-- Rollback: clears barcodes added by enrichment",
      `-- Run in Supabase SQL editor to undo`,
      `UPDATE products SET barcode = NULL`,
      `WHERE id IN (`,
      toUpdate.map((r) => `  '${r.productId}'`).join(",\n"),
      `);`,
    ].join("\n");
    setRollback(rollback);

    setPhase("applying");
    let updated = 0;
    let failed = 0;
    const failedRows: PreviewRow[] = [];

    for (const row of toUpdate) {
      // Double-safety: .is("barcode", null) ensures we never overwrite an existing barcode
      // even if the DB state changed between preview and apply.
      const { error } = await supabase
        .from("products")
        .update({ barcode: row.csvBarcode })
        .eq("id", row.productId!)
        .is("barcode", null);

      if (error) {
        failed++;
        failedRows.push(row);
      } else {
        updated++;
      }
    }

    setStats({ updated, failed, failedRows });
    setPhase("done");

    if (failed === 0) toast.success(`${updated} barcodes applied successfully.`);
    else toast.warning(`${updated} updated, ${failed} failed — see log below.`);
  };

  const handleReset = () => {
    setCsvText("");
    setPreview([]);
    setRollback("");
    setStats(null);
    setPhase("input");
  };

  // ── Render helpers ─────────────────────────────────────────────────────────

  const grouped = (status: RowStatus) => preview.filter((r) => r.status === status);
  const updateCount   = grouped("update").length;
  const skipHas       = grouped("skip_has_barcode").length;
  const skipDup       = grouped("skip_dup_barcode").length;
  const unmatchedRows = grouped("unmatched");

  return (
    <div className="min-h-screen bg-background pb-24">
      <ShopHeader title="Barcode Enrichment" showBack />

      <div className="px-4 py-6 space-y-5 max-w-2xl mx-auto">

        {/* Warning banner */}
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800 space-y-1">
          <p className="font-semibold">One-time utility — read before use</p>
          <ul className="list-disc list-inside space-y-0.5 text-amber-700">
            <li>Only updates the <code className="font-mono bg-amber-100 px-1 rounded">barcode</code> field — nothing else changes</li>
            <li>Products that already have a barcode are <strong>never overwritten</strong></li>
            <li>Always run dry-run first and review before applying</li>
            <li>Keep the rollback SQL shown after apply in case you need to undo</li>
          </ul>
        </div>

        {/* ── INPUT PHASE ── */}
        {phase === "input" && (
          <div className="space-y-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-sm font-medium text-foreground">
                  Matched sheet (CSV)
                </label>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex items-center gap-1.5 text-xs text-primary font-medium border border-primary/40 rounded-lg px-3 py-1.5 hover:bg-primary/5 active:bg-primary/10 transition-colors"
                >
                  <FileUp className="w-3.5 h-3.5" />
                  Upload CSV file
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,text/csv,text/plain"
                  onChange={handleFileUpload}
                  className="hidden"
                />
              </div>
              <p className="text-xs text-muted-foreground mb-2">
                Two columns, header row auto-skipped:&nbsp;
                <code className="font-mono bg-secondary px-1 py-0.5 rounded text-xs">name,barcode</code>
              </p>
              <textarea
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                rows={12}
                placeholder={"name,barcode\nFresh Milk 500ml,6001234000001\nSugar 1kg,6001234000002\nCooking Oil 1L,6001234000003"}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-primary resize-y"
              />
              <p className="text-xs text-muted-foreground mt-1">
                {parseCSV(csvText).length} rows parsed
              </p>
            </div>

            <Button
              onClick={handlePreview}
              disabled={loading || parseCSV(csvText).length === 0}
              className="w-full h-11 gap-2"
            >
              {loading ? "Loading products…" : "Run dry-run preview →"}
            </Button>
          </div>
        )}

        {/* ── PREVIEW PHASE ── */}
        {phase === "preview" && (
          <div className="space-y-4">
            {/* Summary chips */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                { label: "Will update",    count: updateCount,   color: "bg-green-100 text-green-800 border-green-200" },
                { label: "Has barcode",    count: skipHas,       color: "bg-amber-100 text-amber-800 border-amber-200" },
                { label: "Dup barcode",    count: skipDup,       color: "bg-red-100 text-red-800 border-red-200" },
                { label: "No match",       count: unmatchedRows.length, color: "bg-slate-100 text-slate-700 border-slate-200" },
              ].map(({ label, count, color }) => (
                <div key={label} className={cn("rounded-lg border px-3 py-2 text-center", color)}>
                  <p className="text-2xl font-bold">{count}</p>
                  <p className="text-xs mt-0.5">{label}</p>
                </div>
              ))}
            </div>

            {/* Row table */}
            <div className="space-y-1.5 max-h-[50vh] overflow-y-auto pr-1">
              {preview.map((row, i) => {
                const meta = STATUS_META[row.status];
                return (
                  <div
                    key={i}
                    className={cn("rounded-lg border px-3 py-2 flex items-start gap-2 text-sm", meta.color)}
                  >
                    <span className="mt-0.5 shrink-0">{meta.icon}</span>
                    <div className="min-w-0">
                      <p className="font-medium truncate">{row.csvName}</p>
                      <p className="text-xs opacity-80 font-mono">{row.csvBarcode}</p>
                      <p className="text-xs opacity-70 mt-0.5">{row.note}</p>
                    </div>
                    <span className={cn("ml-auto shrink-0 text-xs rounded-full px-2 py-0.5 border font-medium", meta.color)}>
                      {meta.label}
                    </span>
                  </div>
                );
              })}
            </div>

            {/* Unmatched names — copy-friendly list */}
            {unmatchedRows.length > 0 && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 space-y-2">
                <p className="text-xs font-semibold text-slate-700">
                  Unmatched names — check spelling exactly as stored in the database:
                </p>
                <ul className="text-xs font-mono text-slate-600 space-y-0.5 list-disc list-inside">
                  {unmatchedRows.map((r, i) => <li key={i}>{r.csvName}</li>)}
                </ul>
              </div>
            )}

            <div className="flex gap-2 pt-1">
              <Button variant="outline" onClick={handleReset} className="flex-1 gap-1">
                <RotateCcw className="w-4 h-4" /> Start over
              </Button>
              {updateCount > 0 && (
                <Button onClick={handleApply} className="flex-1 gap-1 bg-primary">
                  Apply {updateCount} update{updateCount !== 1 ? "s" : ""}
                </Button>
              )}
            </div>
          </div>
        )}

        {/* ── APPLYING PHASE ── */}
        {phase === "applying" && (
          <div className="text-center py-12 space-y-3">
            <div className="w-10 h-10 border-4 border-primary border-t-transparent rounded-full animate-spin mx-auto" />
            <p className="text-sm text-muted-foreground">Applying barcodes…</p>
          </div>
        )}

        {/* ── DONE PHASE ── */}
        {phase === "done" && stats && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-green-200 bg-green-50 p-4 text-center">
                <p className="text-3xl font-bold text-green-700">{stats.updated}</p>
                <p className="text-sm text-green-600 mt-1">Barcodes applied</p>
              </div>
              <div className={cn("rounded-xl border p-4 text-center", stats.failed > 0 ? "border-red-200 bg-red-50" : "border-slate-200 bg-slate-50")}>
                <p className={cn("text-3xl font-bold", stats.failed > 0 ? "text-red-700" : "text-slate-400")}>{stats.failed}</p>
                <p className={cn("text-sm mt-1", stats.failed > 0 ? "text-red-600" : "text-slate-400")}>Failed</p>
              </div>
            </div>

            {stats.failed > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 space-y-1">
                <p className="text-sm font-semibold text-red-700">Failed rows (likely already had a barcode set between preview and apply):</p>
                {stats.failedRows.map((r, i) => (
                  <p key={i} className="text-xs font-mono text-red-600">{r.csvName} → {r.csvBarcode}</p>
                ))}
              </div>
            )}

            {/* Rollback SQL */}
            {rollbackSql && stats.updated > 0 && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold text-slate-700">Rollback SQL — keep this safe</p>
                  <button
                    onClick={() => { navigator.clipboard.writeText(rollbackSql); toast.success("Copied!"); }}
                    className="flex items-center gap-1 text-xs text-primary hover:underline"
                  >
                    <Copy className="w-3 h-3" /> Copy
                  </button>
                </div>
                <pre className="text-xs font-mono text-slate-600 whitespace-pre-wrap break-all bg-white border border-slate-100 rounded p-2">
                  {rollbackSql}
                </pre>
              </div>
            )}

            <Button variant="outline" onClick={handleReset} className="w-full gap-1">
              <RotateCcw className="w-4 h-4" /> Run another enrichment
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};

export default BarcodeEnrichment;
