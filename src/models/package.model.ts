export const PACKAGE_TYPES = [
  "letter",
  "extra_small",
  "small",
  "medium_small",
  "medium",
  "medium_large",
  "large",
  "extra_large",
  "other",
] as const;

export type PackageType = (typeof PACKAGE_TYPES)[number];

/** How many different package sizes one order can list. How many there are of each has no limit. */
export const MAX_PACKAGE_SIZES = 50;

export interface OrderPackageEntry {
  package_type: PackageType;
  /** Of one package, like its sides. */
  weight_lbs: number;
  package_length: number;
  package_width: number;
  package_height: number;
  /** How many packages are like this one; left out for a single one. */
  count?: number;
}

export interface OrderPackageLegacyTotals {
  weight_lbs?: number | null;
  package_length?: number | null;
  package_width?: number | null;
  package_height?: number | null;
}

export const PACKAGE_TYPE_LABELS: Record<PackageType, string> = {
  letter: "Letter",
  extra_small: "Extra Small",
  small: "Small",
  medium_small: "Medium-small",
  medium: "Medium",
  medium_large: "Medium-large",
  large: "Large",
  extra_large: "Extra Large",
  other: "Other",
};

/** Client-defined multipliers applied to base cost. */
export const PACKAGE_FACTORS: Record<PackageType, number> = {
  letter: 0.01,
  extra_small: 0.01,
  small: 0.02,
  medium_small: 0.022,
  medium: 0.05,
  medium_large: 0.09,
  large: 0.2,
  extra_large: 0.6,
  other: 0.05,
};

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function positiveNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function packageFactorForType(type: PackageType): number {
  return PACKAGE_FACTORS[type];
}

/** Every package adds the factor of its type. */
export function totalPackageFactorForEntries(packages: readonly OrderPackageEntry[]): number {
  const total = packages.reduce((sum, p) => sum + packageFactorForType(p.package_type) * (p.count ?? 1), 0);
  return Math.round(total * 1e6) / 1e6;
}

export function formatPackageDimensions(entry: Pick<OrderPackageEntry, "package_length" | "package_width" | "package_height">): string {
  return `${entry.package_length} × ${entry.package_width} × ${entry.package_height} in`;
}

/** "14 × 10 × 6 in", or "24 packages of 14 × 10 × 6 in · 1 package of 8 × 6 × 4 in". */
export function describePackages(packages: readonly OrderPackageEntry[]): string {
  const bySize = new Map<string, number>();
  for (const p of packages) {
    const size = formatPackageDimensions(p);
    bySize.set(size, (bySize.get(size) ?? 0) + (p.count ?? 1));
  }
  const sizes = [...bySize];
  if (sizes.length === 1 && sizes[0][1] === 1) return sizes[0][0];
  return sizes.map(([size, n]) => `${n} package${n === 1 ? "" : "s"} of ${size}`).join(" · ");
}

/** The order's whole weight, its longest sides and its packages in words. */
export function rollupOrderTotalsFromPackages(packages: readonly OrderPackageEntry[]): {
  weight_lbs: number;
  package_length: number;
  package_width: number;
  package_height: number;
  dimensions: string;
} {
  const weight_lbs = round3(packages.reduce((sum, p) => sum + p.weight_lbs * (p.count ?? 1), 0));
  const package_length = Math.max(...packages.map((p) => p.package_length));
  const package_width = Math.max(...packages.map((p) => p.package_width));
  const package_height = Math.max(...packages.map((p) => p.package_height));

  return { weight_lbs, package_length, package_width, package_height, dimensions: describePackages(packages) };
}

export function defaultOrderPackageEntry(type: PackageType = "medium"): OrderPackageEntry {
  return {
    package_type: type,
    weight_lbs: 1,
    package_length: 1,
    package_width: 1,
    package_height: 1,
  };
}

function parsePackageEntry(
  item: unknown,
  legacy?: OrderPackageLegacyTotals
): OrderPackageEntry | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (!isPackageType(row.package_type)) return null;

  const weight_lbs = positiveNumber(row.weight_lbs) ?? positiveNumber(legacy?.weight_lbs);
  const package_length =
    positiveNumber(row.package_length) ?? positiveNumber(legacy?.package_length);
  const package_width = positiveNumber(row.package_width) ?? positiveNumber(legacy?.package_width);
  const package_height =
    positiveNumber(row.package_height) ?? positiveNumber(legacy?.package_height);

  if (
    weight_lbs == null ||
    package_length == null ||
    package_width == null ||
    package_height == null
  ) {
    return null;
  }

  const count = Math.floor(positiveNumber(row.count) ?? 1);
  return {
    package_type: row.package_type,
    weight_lbs,
    package_length,
    package_width,
    package_height,
    ...(count > 1 ? { count } : {}),
  };
}

export function normalizeOrderPackages(
  packages: Partial<OrderPackageEntry>[] | undefined,
  legacyType?: PackageType | null,
  legacyTotals?: OrderPackageLegacyTotals
): OrderPackageEntry[] {
  if (packages && packages.length > 0) {
    const parsed = packages
      .map((item) => parsePackageEntry(item, legacyTotals))
      .filter((item): item is OrderPackageEntry => item != null);
    if (parsed.length > 0) {
      return parsed;
    }
  }
  const type = legacyType ?? "medium";
  const fromLegacy = parsePackageEntry({ package_type: type }, legacyTotals);
  return [fromLegacy ?? defaultOrderPackageEntry(type)];
}

export function isPackageType(value: unknown): value is PackageType {
  return typeof value === "string" && (PACKAGE_TYPES as readonly string[]).includes(value);
}

export function parseOrderPackagesFromStorage(
  raw: unknown,
  legacyType?: PackageType | null,
  legacyTotals?: OrderPackageLegacyTotals
): OrderPackageEntry[] {
  if (raw != null) {
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
    }
    if (Array.isArray(parsed)) {
      const applyLegacy = parsed.length === 1 ? legacyTotals : undefined;
      const entries = parsed
        .map((item) => parsePackageEntry(item, applyLegacy))
        .filter((item): item is OrderPackageEntry => item != null);
      if (entries.length > 0) {
        return entries;
      }
    }
  }
  return normalizeOrderPackages(undefined, legacyType, legacyTotals);
}
