import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsScreen } from "./SettingsScreen";
import type { Settings } from "../api/types";

const settings: Settings = {
  instanceUrl: "192.168.0.12:8080",
  warnNotFrozenAfterDays: 3,
  warnFrozenOverDays: 45,
  labelWidthMm: 40,
  labelHeightMm: 30,
  labelDpi: 300,
  weightUnit: "g",
  printerDevice: "Niimbot B1",
  printRotation: 90,
  printDensity: 3,
  methodOptions: ["V60 02", "Origami (Conical)"],
  grinderOptions: ["1Zpresso ZP6"],
  varietyOptions: ["Bourbon", "Geisha"],
  processOptions: ["Natural", "Washed"],
  filterOptions: ["Cafec Abaca"],
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(settings), { status: 200 }))
  );
});

function renderWithClient(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("SettingsScreen", () => {
  it("shows the editable Niimbot B1 printer, thresholds and option chips", async () => {
    renderWithClient(<SettingsScreen />);
    expect(await screen.findByDisplayValue("Niimbot B1")).toBeInTheDocument();
    expect(screen.getByDisplayValue("3")).toBeInTheDocument(); // warn-not-frozen days
    expect(screen.getByDisplayValue("45")).toBeInTheDocument(); // warn-frozen-over days
    expect(screen.getByText(/V60 02/)).toBeInTheDocument(); // method chip
  });

  it("shows the direct-print rotation and density with the current values pressed", async () => {
    renderWithClient(<SettingsScreen />);
    const rotation = await screen.findByRole("group", { name: "Print rotation" });
    expect(within(rotation).getByRole("button", { name: "90°" })).toHaveAttribute("aria-pressed", "true");
    expect(within(rotation).getByRole("button", { name: "0°" })).toHaveAttribute("aria-pressed", "false");
    const density = screen.getByRole("group", { name: "Print density" });
    expect(within(density).getByRole("button", { name: "3" })).toHaveAttribute("aria-pressed", "true");
  });
});
