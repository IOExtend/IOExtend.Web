export const downgradeProfiles = [2026, 2025, 2024, 2023, 2022, 2021, 2020];

export function targetReleases(source) {
  return source <= 2027 ? downgradeProfiles.filter(year => year < source) : [];
}
