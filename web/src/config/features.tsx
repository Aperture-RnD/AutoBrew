/**
 * Runtime feature flags (from `/config.json` → `features`, validated in runtimeConfig.ts).
 * Pages read them with {@link useFeatures}; everything defaults to OFF, so a component
 * rendered outside the provider (e.g. in a test) gets the safe default.
 */
import { createContext, use } from "react";
import type { ReactNode } from "react";
import { DEFAULT_FEATURES, type FeatureFlags } from "./runtimeConfig";

const FeaturesContext = createContext<FeatureFlags>(DEFAULT_FEATURES);

/** Provides the feature flags to the app. */
export function FeaturesProvider({
  features,
  children,
}: {
  features: FeatureFlags;
  children: ReactNode;
}) {
  return <FeaturesContext value={features}>{children}</FeaturesContext>;
}

/** Current feature flags (defaults when no provider is mounted). */
export function useFeatures(): FeatureFlags {
  return use(FeaturesContext);
}
