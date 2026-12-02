import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { PortalShell, StatCard } from "@/components/portal-shell";
import { RoleGuard } from "@/components/role-guard";
import {
  getShipments,
  isLclShipment,
  parseShipmentDescription,
  STATUS_LABEL,
  statusColor,
  consolidateShipments,
  moveShipmentToConsolidation,
  removeShipmentFromConsolidation,
  releaseConsolidation,
  updateShipmentStatus,
  type Shipment,
} from "@/lib/data";
import { AlertCircle, Boxes, CheckCircle2, PackageCheck, Scan, Warehouse } from "lucide-react";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/warehouse")({
  head: () => ({
    meta: [{ title: "Warehouse — VoltCargo" }, { name: "robots", content: "noindex" }],
  }),
  component: WarehousePage,
});

function WarehousePage() {
  return (
    <RoleGuard role="warehouse" allowed={["admin", "staff_warehouse_cn"]}>
      <WarehouseContent />
    </RoleGuard>
  );
}

function WarehouseContent() {
  const queryClient = useQueryClient();
  const {
    data: shipments = [],
    isLoading,
    error,
  } = useQuery({
    queryKey: ["warehouse-shipments"],
    queryFn: getShipments,
  });
  const [scan, setScan] = useState("");
  const [feed, setFeed] = useState<{ code: string; action: string; time: string }[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [selectedForConsolidation, setSelectedForConsolidation] = useState<string[]>([]);
  const statusMutation = useMutation({
    mutationFn: ({
      code,
      status,
      note,
    }: {
      code: string;
      status: "received_cn" | "consolidated" | "in_transit";
      note: string;
    }) => updateShipmentStatus(code, status, note),
    onSuccess: async (_, variables) => {
      setActionError(null);
      setActionMessage(`${variables.code.toUpperCase()} updated successfully.`);
      setFeed((items) => [
        {
          code: variables.code.toUpperCase(),
          action: variables.note,
          time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        },
        ...items,
      ]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["warehouse-shipments"] }),
        queryClient.invalidateQueries({ queryKey: ["admin-data"] }),
        queryClient.invalidateQueries({ queryKey: ["delivery-shipments"] }),
        queryClient.invalidateQueries({ queryKey: ["portal-notifications"] }),
      ]);
    },
    onError: (err) => {
      setActionMessage(null);
      setActionError(err instanceof Error ? err.message : "Could not update shipment status.");
    },
  });
  const consolidationMutation = useMutation({
    mutationFn: () => consolidateShipments(selectedForConsolidation),
    onSuccess: async (reference) => {
      setSelectedForConsolidation([]);
      setActionError(null);
      setActionMessage(`Created ${reference} with ${selectedForConsolidation.length} shipment(s).`);
      await queryClient.invalidateQueries({ queryKey: ["warehouse-shipments"] });
    },
    onError: (err) => {
      setActionMessage(null);
      setActionError(err instanceof Error ? err.message : "Could not create consolidation.");
    },
  });

  const awaitingArrival = shipments.filter((s) => s.status === "created");
  const readyForQc = shipments.filter((s) => s.status === "received_cn");
  const readyToConsolidate = shipments.filter((s) => s.status === "qc" && isLclShipment(s));
  const readyForFreight = shipments.filter(
    (s) => (s.status === "qc" && !isLclShipment(s)) || s.status === "consolidated",
  );
  const consolidated = shipments.filter((s) => s.status === "consolidated");
  const inHub = shipments.filter((s) => ["received_cn", "qc", "consolidated"].includes(s.status));

  const receiveShipment = () => {
    const code = scan.trim().toUpperCase();
    if (!code) return;
    receiveCode(code);
  };

  const receiveCode = (code: string) => {
    const shipment = shipments.find((s) => s.code.toUpperCase() === code.toUpperCase());
    if (!shipment) {
      setActionMessage(null);
      setActionError("Shipment code not found in the warehouse queue.");
      return;
    }
    if (shipment.status !== "created") {
      setActionMessage(null);
      setActionError(
        `${shipment.code} is already ${STATUS_LABEL[shipment.status].toLowerCase()} and cannot be received again.`,
      );
      return;
    }
    setActionError(null);
    statusMutation.mutate({
      code,
      status: "received_cn",
      note: "Received at China warehouse",
    });
    setScan("");
  };

  const toggleConsolidationSelection = (shipment: Shipment) => {
    if (shipment.status !== "qc") {
      setActionMessage(null);
      setActionError(`${shipment.code} must pass QC before consolidation.`);
      return;
    }
    if (!isLclShipment(shipment)) {
      setActionMessage(null);
      setActionError(`${shipment.code} is not LCL. Release it directly to international freight.`);
      return;
    }
    setActionError(null);
    setSelectedForConsolidation((selected) =>
      selected.includes(shipment.code)
        ? selected.filter((code) => code !== shipment.code)
        : [...selected, shipment.code],
    );
  };

  const releaseToFreight = (shipment: Shipment) => {
    const ready =
      (shipment.status === "qc" && !isLclShipment(shipment)) || shipment.status === "consolidated";
    if (!ready) {
      setActionMessage(null);
      setActionError(`${shipment.code} is not ready for international freight.`);
      return;
    }
    setActionError(null);
    statusMutation.mutate({
      code: shipment.code,
      status: "in_transit",
      note:
        shipment.status === "consolidated"
          ? "LCL consolidation released to international freight"
          : "Released to international freight",
    });
  };

  return (
    <PortalShell
      role="warehouse"
      title="China Warehouse Control"
      subtitle="Receiving, staging, QC handoff, and consolidation"
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Awaiting arrival"
          value={isLoading ? "..." : awaitingArrival.length}
          accent="orange"
        />
        <StatCard
          label="Ready for QC"
          value={isLoading ? "..." : readyForQc.length}
          accent="brand"
        />
        <StatCard
          label="LCL consolidation"
          value={isLoading ? "..." : readyToConsolidate.length}
          accent="green"
        />
        <StatCard
          label="Ready for freight"
          value={isLoading ? "..." : readyForFreight.length}
          accent="brand"
        />
      </div>

      {(error || actionError) && (
        <div className="mt-6 flex items-start gap-3 rounded-2xl border border-accent-red/10 bg-accent-red/5 p-5 text-sm text-navy/70">
          <AlertCircle className="mt-0.5 h-4 w-4 text-accent-red" />
          <p>
            {actionError ??
              (error instanceof Error ? error.message : "Could not load warehouse queue.")}
          </p>
        </div>
      )}

      {actionMessage && !actionError && (
        <div className="mt-6 flex items-start gap-3 rounded-2xl border border-accent-green/10 bg-accent-green/5 p-5 text-sm text-navy/70">
          <CheckCircle2 className="mt-0.5 h-4 w-4 text-accent-green" />
          <p>{actionMessage}</p>
        </div>
      )}

      <section className="mt-8 grid gap-6 xl:grid-cols-[1.05fr_0.95fr]">
        <div
          id="receive"
          className="overflow-hidden rounded-3xl border border-navy/5 bg-white shadow-sm"
        >
          <div className="bg-navy p-6 text-white">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-xs font-bold tracking-widest text-white/40 uppercase">
                  Inbound Desk
                </p>
                <h2 className="mt-2 text-2xl font-bold">Scan and receive packages</h2>
                <p className="mt-2 max-w-xl text-sm text-white/55">
                  Confirm arrivals into the China hub and move consignments into QC visibility.
                </p>
              </div>
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/10 text-brand">
                <Scan className="h-6 w-6" />
              </div>
            </div>
            <div className="mt-6 flex flex-col gap-3 sm:flex-row">
              <input
                value={scan}
                onChange={(e) => setScan(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && receiveShipment()}
                placeholder="VC-2026-A9F3C8D2E1B4"
                className="min-w-0 flex-1 rounded-2xl border border-white/10 bg-white/10 px-4 py-3 font-mono text-sm text-white placeholder:text-white/35 focus:border-brand focus:outline-none"
              />
              <button
                onClick={receiveShipment}
                disabled={statusMutation.isPending || !scan.trim()}
                className="rounded-2xl bg-brand px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-brand/90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {statusMutation.isPending ? "Updating..." : "Receive"}
              </button>
            </div>
          </div>

          <div className="grid gap-4 p-6 md:grid-cols-3">
            <HubMetric label="Created" value={awaitingArrival.length} desc="Not yet scanned" />
            <HubMetric label="QC handoff" value={readyForQc.length} desc="Waiting inspection" />
            <HubMetric label="Consolidated" value={consolidated.length} desc="LCL grouped" />
          </div>

          <div className="border-t border-navy/5 p-6">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="font-semibold">Awaiting supplier delivery</h3>
                <p className="text-xs text-navy/45">
                  Receive consignments without scanning manually.
                </p>
              </div>
              <span className="rounded-full bg-accent-orange/10 px-3 py-1 text-xs font-semibold text-accent-orange">
                {awaitingArrival.length} pending
              </span>
            </div>
            <div className="space-y-3">
              {awaitingArrival.slice(0, 5).map((shipment) => (
                <AwaitingArrivalCard
                  key={shipment.code}
                  shipment={shipment}
                  loading={statusMutation.isPending}
                  onReceive={() => receiveCode(shipment.code)}
                />
              ))}
              {awaitingArrival.length === 0 && (
                <EmptyState text="No consignments are awaiting arrival." />
              )}
            </div>
          </div>
        </div>

        <div className="rounded-3xl border border-navy/5 bg-white p-6 shadow-sm">
          <div className="mb-5 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold">Warehouse activity</h2>
              <p className="text-xs text-navy/45">Latest successful scans and status updates</p>
            </div>
            <Warehouse className="h-5 w-5 text-brand" />
          </div>
          <div className="space-y-3">
            {(feed.length
              ? feed
              : inHub
                  .slice(0, 4)
                  .map((s) => ({ code: s.code, action: STATUS_LABEL[s.status], time: s.createdAt }))
            ).map((f) => (
              <div
                key={`${f.code}-${f.action}-${f.time}`}
                className="flex items-center justify-between rounded-2xl bg-surface p-4"
              >
                <div>
                  <p className="font-mono text-sm font-bold text-brand">{f.code}</p>
                  <p className="text-xs text-navy/55">{f.action}</p>
                </div>
                <span className="text-xs font-semibold text-navy/35">{f.time}</span>
              </div>
            ))}
            {!feed.length && !inHub.length && <EmptyState text="No warehouse activity yet." />}
          </div>
        </div>
      </section>

      <section
        id="consolidate"
        className="mt-8 rounded-3xl border border-navy/5 bg-white shadow-sm"
      >
        <div className="flex flex-col justify-between gap-4 border-b border-navy/5 p-6 md:flex-row md:items-center">
          <div>
            <h2 className="text-xl font-bold">LCL Consolidation Workbench</h2>
            <p className="text-sm text-navy/50">
              Only LCL shipments appear here for container grouping. Air and FCL go straight to
              freight release after QC.
            </p>
            <p className="mt-2 text-xs text-navy/45">
              Clicking "Mark consolidated" records that the LCL consignment has been physically
              grouped for ocean freight. Select one or more consignments to create one traceable
              consolidation, then release it to International Freight Release.
            </p>
          </div>
          <div className="rounded-full bg-brand/10 px-4 py-2 text-sm font-semibold text-brand">
            {selectedForConsolidation.length
              ? `${selectedForConsolidation.length} selected`
              : `${readyToConsolidate.length} ready`}
          </div>
        </div>
        {readyToConsolidate.length > 0 && (
          <div className="flex flex-col gap-3 border-b border-navy/5 bg-brand/5 p-6 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-navy/65">
              Selected goods will share one consolidation reference and remain linked after release.
            </p>
            <button
              onClick={() => consolidationMutation.mutate()}
              disabled={!selectedForConsolidation.length || consolidationMutation.isPending}
              className="rounded-full bg-brand px-4 py-2 text-xs font-semibold text-white hover:bg-brand/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {consolidationMutation.isPending ? "Creating..." : "Create consolidation"}
            </button>
          </div>
        )}

        <div className="grid gap-4 p-6 lg:grid-cols-2">
          {readyToConsolidate.map((s) => (
            <WarehouseCard
              key={s.code}
              shipment={s}
              loading={statusMutation.isPending}
              actionLabel="Mark consolidated"
              selected={selectedForConsolidation.includes(s.code)}
              onConsolidate={() => toggleConsolidationSelection(s)}
            />
          ))}
          {readyToConsolidate.length === 0 && (
            <EmptyState text="No QC-approved LCL shipments are ready for consolidation." />
          )}
        </div>
      </section>

      <ConsolidationGroups shipments={shipments} />

      <section className="mt-8 rounded-3xl border border-navy/5 bg-white shadow-sm">
        <div className="flex flex-col justify-between gap-4 border-b border-navy/5 p-6 md:flex-row md:items-center">
          <div>
            <h2 className="text-xl font-bold">International Freight Release</h2>
            <p className="text-sm text-navy/50">
              Release air/FCL shipments after QC, or LCL shipments after consolidation.
            </p>
          </div>
          <div className="rounded-full bg-brand/10 px-4 py-2 text-sm font-semibold text-brand">
            {readyForFreight.length} ready
          </div>
        </div>
        <div className="grid gap-4 p-6 lg:grid-cols-2">
          {readyForFreight.map((shipment) => (
            <WarehouseCard
              key={shipment.code}
              shipment={shipment}
              loading={statusMutation.isPending}
              actionLabel="Release to freight"
              onConsolidate={() => releaseToFreight(shipment)}
            />
          ))}
          {readyForFreight.length === 0 && (
            <EmptyState text="No shipments are ready for international freight release." />
          )}
        </div>
      </section>
    </PortalShell>
  );
}

function AwaitingArrivalCard({
  shipment,
  loading,
  onReceive,
}: {
  shipment: Shipment;
  loading: boolean;
  onReceive: () => void;
}) {
  const description = parseShipmentDescription(shipment.description);

  return (
    <div className="flex flex-col justify-between gap-3 rounded-2xl bg-surface p-4 sm:flex-row sm:items-center">
      <div>
        <p className="font-mono text-sm font-bold text-brand">{shipment.code}</p>
        <p className="text-sm font-semibold text-navy">{shipment.client}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {description.path && (
            <span className="rounded-full bg-brand/10 px-2 py-1 text-[11px] font-semibold text-brand">
              {description.path}
            </span>
          )}
          {description.service && (
            <span className="rounded-full bg-white px-2 py-1 text-[11px] font-semibold text-navy/50">
              {description.service}
            </span>
          )}
        </div>
        <p className="mt-2 text-xs text-navy/45">
          {description.item || shipment.description || "No description"}
        </p>
      </div>
      <button
        onClick={onReceive}
        disabled={loading}
        className="rounded-full bg-brand px-4 py-2 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-60"
      >
        Receive
      </button>
    </div>
  );
}

function HubMetric({ label, value, desc }: { label: string; value: number; desc: string }) {
  return (
    <div className="rounded-2xl bg-surface p-5">
      <p className="text-xs font-bold tracking-widest text-navy/40 uppercase">{label}</p>
      <p className="mt-2 text-3xl font-bold">{value}</p>
      <p className="mt-2 text-xs text-navy/45">{desc}</p>
    </div>
  );
}

function WarehouseCard({
  shipment,
  loading,
  actionLabel = "Consolidate",
  onConsolidate,
  selected = false,
}: {
  shipment: Shipment;
  loading: boolean;
  actionLabel?: string;
  onConsolidate: () => void;
  selected?: boolean;
}) {
  const description = parseShipmentDescription(shipment.description);
  const measurement =
    shipment.mode === "Air"
      ? { label: "Weight", value: `${shipment.weightKg} kg` }
      : { label: "Volume", value: `${shipment.cbm} CBM` };

  return (
    <div
      className={cn(
        "rounded-2xl border bg-surface p-5",
        selected ? "border-brand ring-2 ring-brand/20" : "border-navy/5",
      )}
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="font-mono text-sm font-bold text-brand">{shipment.code}</p>
          <h3 className="mt-1 font-semibold">{shipment.client}</h3>
          <div className="mt-2 flex flex-wrap gap-2">
            {description.path && (
              <span className="rounded-full bg-brand/10 px-2 py-1 text-[11px] font-semibold text-brand">
                {description.path}
              </span>
            )}
            {description.service && (
              <span className="rounded-full bg-white px-2 py-1 text-[11px] font-semibold text-navy/50">
                {description.service}
              </span>
            )}
          </div>
          <p className="mt-2 text-xs text-navy/50">
            {description.item || shipment.description || "Shipment cargo"}
          </p>
          {shipment.consolidationReference && (
            <p className="mt-2 font-mono text-[11px] font-semibold text-brand">
              Consolidation: {shipment.consolidationReference}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {actionLabel === "Mark consolidated" && (
            <span
              className={cn(
                "rounded-full px-2.5 py-1 text-xs font-semibold",
                selected ? "bg-brand text-white" : "bg-white text-navy/45",
              )}
            >
              {selected ? "Selected" : "Select"}
            </span>
          )}
          <span
            className={cn(
              "rounded-full px-2.5 py-1 text-xs ring-1 ring-inset",
              statusColor(shipment.status),
            )}
          >
            {STATUS_LABEL[shipment.status]}
          </span>
        </div>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-3 text-sm">
        <MiniDetail label="Pieces" value={shipment.pieces} />
        <MiniDetail label={measurement.label} value={measurement.value} />
      </div>
      <div className="mt-5 flex flex-wrap gap-2">
        <button
          onClick={onConsolidate}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-full bg-brand px-4 py-2 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-60"
        >
          <PackageCheck className="h-3.5 w-3.5" /> {actionLabel}
        </button>
        <span className="inline-flex items-center gap-1 rounded-full bg-accent-green/10 px-4 py-2 text-xs font-semibold text-accent-green">
          <CheckCircle2 className="h-3.5 w-3.5" /> QC approved
        </span>
      </div>
    </div>
  );
}

function ConsolidationGroups({ shipments }: { shipments: Shipment[] }) {
  const queryClient = useQueryClient();
  const [moveTargets, setMoveTargets] = useState<Record<string, string>>({});
  const correctionMutation = useMutation({
    mutationFn: ({ code, target }: { code: string; target: string | null }) =>
      target ? moveShipmentToConsolidation(code, target) : removeShipmentFromConsolidation(code),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["warehouse-shipments"] });
      void queryClient.invalidateQueries({ queryKey: ["admin-data"] });
    },
  });
  const releaseMutation = useMutation({
    mutationFn: releaseConsolidation,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["warehouse-shipments"] });
      void queryClient.invalidateQueries({ queryKey: ["admin-data"] });
      void queryClient.invalidateQueries({ queryKey: ["delivery-shipments"] });
      void queryClient.invalidateQueries({ queryKey: ["portal-notifications"] });
    },
  });
  const groups = [
    ...new Set(shipments.map((shipment) => shipment.consolidationReference).filter(Boolean)),
  ]
    .map((reference) => ({
      reference: reference as string,
      shipments: shipments.filter((shipment) => shipment.consolidationReference === reference),
    }))
    .filter((group) => group.shipments.some((shipment) => shipment.status === "consolidated"))
    .sort((a, b) => b.reference.localeCompare(a.reference));

  if (!groups.length) return null;
  return (
    <section className="mt-8 rounded-3xl border border-navy/5 bg-white p-6 shadow-sm">
      <div className="mb-5 flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold">Active consolidations</h2>
          <p className="text-sm text-navy/50">
            Every shipment remains visibly linked to its LCL group. Corrections are available before
            the group is released. Use “Release group” to send all unreleased goods to freight.
          </p>
        </div>
        <Boxes className="h-5 w-5 text-brand" />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {groups.map((group) => (
          <div key={group.reference} className="rounded-2xl border border-brand/15 bg-brand/5 p-4">
            <div className="flex items-center justify-between gap-3">
              <p className="font-mono text-sm font-bold text-brand">{group.reference}</p>
              <div className="flex items-center gap-2">
                <span className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-navy/55">
                  {group.shipments.length} shipment{group.shipments.length === 1 ? "" : "s"}
                </span>
                {group.shipments.some((shipment) => shipment.status === "consolidated") && (
                  <button
                    onClick={() => releaseMutation.mutate(group.reference)}
                    disabled={releaseMutation.isPending}
                    className="rounded-full bg-brand px-3 py-1 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50"
                  >
                    {releaseMutation.isPending ? "Releasing..." : "Release group"}
                  </button>
                )}
              </div>
            </div>
            <div className="mt-3 space-y-2">
              {group.shipments.map((shipment) => (
                <div
                  key={shipment.code}
                  className="flex items-center justify-between rounded-xl bg-white px-3 py-2 text-xs"
                >
                  <div>
                    <p className="font-mono font-bold text-navy">{shipment.code}</p>
                    <p className="text-navy/55">
                      {shipment.client} · {shipment.pieces} pcs
                    </p>
                  </div>
                  {shipment.status === "consolidated" && (
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <select
                        value={moveTargets[shipment.code] ?? ""}
                        onChange={(event) =>
                          setMoveTargets((targets) => ({
                            ...targets,
                            [shipment.code]: event.target.value,
                          }))
                        }
                        className="max-w-[160px] rounded-full border border-navy/10 bg-white px-2 py-1 text-[11px] text-navy/70"
                        aria-label={`Move ${shipment.code} to another consolidation`}
                      >
                        <option value="">Move to...</option>
                        {groups
                          .filter((destination) => destination.reference !== group.reference)
                          .map((destination) => (
                            <option key={destination.reference} value={destination.reference}>
                              {destination.reference}
                            </option>
                          ))}
                      </select>
                      <button
                        onClick={() =>
                          correctionMutation.mutate({
                            code: shipment.code,
                            target: moveTargets[shipment.code] || null,
                          })
                        }
                        disabled={
                          correctionMutation.isPending ||
                          (!moveTargets[shipment.code] &&
                            correctionMutation.variables?.code === shipment.code)
                        }
                        className="rounded-full bg-brand px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                      >
                        {moveTargets[shipment.code] ? "Move" : "Remove"}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function MiniDetail({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-xl bg-white p-3">
      <p className="text-[11px] font-semibold text-navy/40">{label}</p>
      <p className="mt-1 font-bold text-navy">{value}</p>
    </div>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <div className="col-span-full rounded-2xl border border-dashed border-navy/10 bg-surface p-8 text-center text-sm text-navy/50">
      {text}
    </div>
  );
}
