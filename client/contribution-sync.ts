import type { PluginCleanup } from "@getpaseo/plugin";
import {
  canUseSlotForInstance,
  countLocalUnscopedSlotInstances,
  subscribeLocalSlotInstances,
  type ReasoningBodySlotRegistry,
} from "./reasoning-slot.ts";

export interface DynamicContributionSettings {
  readonly enabled: boolean;
  readonly respectVividFold: boolean;
  readonly showComposerToggle: boolean;
}

export interface ContributionSyncOptions {
  readonly getValues: () => DynamicContributionSettings;
  readonly isLoaded?: () => boolean;
  readonly slotRegistry: Pick<
    ReasoningBodySlotRegistry,
    "hasActiveHost" | "subscribe" | "canUseSlotForInstance"
  >;
  readonly neutralSlotRegistry?: Pick<
    ReasoningBodySlotRegistry,
    "hasActiveHost" | "subscribe" | "canUseSlotForInstance"
  >;
  readonly providerId?: string;
  readonly hostId?: string;
  readonly instanceId?: string;
  readonly registerSlotProvider: () => PluginCleanup;
  readonly registerNeutralSlotProvider?: () => PluginCleanup;
  readonly registerTransformer: () => PluginCleanup;
  readonly registerComposerItem: () => PluginCleanup;
  readonly nudge: () => void;
}

export interface ContributionSyncController {
  readonly sync: () => void;
  readonly dispose: () => void;
  readonly hasActiveTransformer: () => boolean;
}

/**
 * Coordinates dynamic plugin contributions (slot provider, standalone timeline
 * transformer, and composer toggle) with dual reentrancy protection:
 * 1. Reentrancy guard + dirty-flag convergence loop (`syncing` / `resyncNeeded`).
 * 2. Filtered `slotRegistry` subscription that only re-syncs when effective slot
 *    availability actually changes, ignoring self-triggered provider notices.
 */
export function createContributionSyncController(
  options: ContributionSyncOptions,
): ContributionSyncController {
  const {
    getValues,
    isLoaded = () => true,
    slotRegistry,
    neutralSlotRegistry,
    providerId,
    hostId,
    instanceId,
    registerSlotProvider,
    registerNeutralSlotProvider,
    registerTransformer,
    registerComposerItem,
    nudge,
  } = options;

  let disposed = false;
  let syncing = false;
  let resyncNeeded = false;

  let removeSlotProvider: PluginCleanup | null = null;
  let removeNeutralSlotProvider: PluginCleanup | null = null;
  let removeTransformer: PluginCleanup | null = null;
  let removeComposerItem: PluginCleanup | null = null;
  let prevRespectVividFold = getValues().respectVividFold;

  const hasUnscopedMultiHostConflict = (): boolean =>
    Boolean(providerId && !hostId?.trim() && countLocalUnscopedSlotInstances(providerId) >= 2);

  const isRegistrySlotAvailable = (
    registry:
      | Pick<ReasoningBodySlotRegistry, "hasActiveHost" | "subscribe" | "canUseSlotForInstance">
      | undefined,
  ): boolean => {
    if (!registry) return false;
    if (providerId) {
      return canUseSlotForInstance(registry as ReasoningBodySlotRegistry, {
        providerId,
        hostId,
        instanceId,
      });
    }
    return registry.hasActiveHost(hostId);
  };

  const isVividSlotAvailable = (): boolean => isRegistrySlotAvailable(slotRegistry);
  const isNeutralSlotAvailable = (): boolean => isRegistrySlotAvailable(neutralSlotRegistry);

  const cleanupRegistrations = () => {
    if (removeSlotProvider) {
      const remover = removeSlotProvider;
      removeSlotProvider = null;
      void remover();
    }
    if (removeNeutralSlotProvider) {
      const remover = removeNeutralSlotProvider;
      removeNeutralSlotProvider = null;
      void remover();
    }
    if (removeTransformer) {
      const remover = removeTransformer;
      removeTransformer = null;
      void remover();
    }
    if (removeComposerItem) {
      const remover = removeComposerItem;
      removeComposerItem = null;
      void remover();
    }
  };

  const sync = () => {
    if (disposed) return;
    if (syncing) {
      resyncNeeded = true;
      return;
    }

    syncing = true;
    try {
      do {
        resyncNeeded = false;
        if (!isLoaded()) {
          cleanupRegistrations();
          break;
        }

        const values = getValues();
        const shouldRegisterSlotProvider = values.enabled && !hasUnscopedMultiHostConflict();

        if (shouldRegisterSlotProvider && !removeSlotProvider) {
          removeSlotProvider = registerSlotProvider();
        } else if (!shouldRegisterSlotProvider && removeSlotProvider) {
          const remover = removeSlotProvider;
          removeSlotProvider = null;
          void remover();
        }
        if (disposed) break;

        if (registerNeutralSlotProvider) {
          if (shouldRegisterSlotProvider && !removeNeutralSlotProvider) {
            removeNeutralSlotProvider = registerNeutralSlotProvider();
          } else if (!shouldRegisterSlotProvider && removeNeutralSlotProvider) {
            const remover = removeNeutralSlotProvider;
            removeNeutralSlotProvider = null;
            void remover();
          }
          if (disposed) break;
        }

        const vividSlotActive = values.respectVividFold && isVividSlotAvailable();
        const neutralSlotActive = isNeutralSlotAvailable();
        const shouldRegisterTransformer = values.enabled && !vividSlotActive && !neutralSlotActive;

        if (shouldRegisterTransformer && !removeTransformer) {
          removeTransformer = registerTransformer();
        } else if (!shouldRegisterTransformer && removeTransformer) {
          const remover = removeTransformer;
          removeTransformer = null;
          void remover();
        } else if (shouldRegisterTransformer && values.respectVividFold !== prevRespectVividFold) {
          nudge();
        }
        prevRespectVividFold = values.respectVividFold;
        if (disposed) break;

        if (values.showComposerToggle && !removeComposerItem) {
          removeComposerItem = registerComposerItem();
        } else if (!values.showComposerToggle && removeComposerItem) {
          const remover = removeComposerItem;
          removeComposerItem = null;
          void remover();
        }
      } while (resyncNeeded && !disposed);
    } finally {
      syncing = false;
      resyncNeeded = false;
      if (disposed) {
        cleanupRegistrations();
      }
    }
  };

  let lastVividHostActive = isVividSlotAvailable();
  let lastNeutralHostActive = isNeutralSlotAvailable();
  let lastMultiHostConflict = hasUnscopedMultiHostConflict();
  const handleSlotChange = () => {
    const vividHostActive = isVividSlotAvailable();
    const neutralHostActive = isNeutralSlotAvailable();
    const multiHostConflict = hasUnscopedMultiHostConflict();
    if (
      vividHostActive === lastVividHostActive &&
      neutralHostActive === lastNeutralHostActive &&
      multiHostConflict === lastMultiHostConflict
    ) {
      return;
    }
    lastVividHostActive = vividHostActive;
    lastNeutralHostActive = neutralHostActive;
    lastMultiHostConflict = multiHostConflict;
    sync();
  };

  const unsubscribeSlot = slotRegistry.subscribe(handleSlotChange);
  const unsubscribeNeutralSlot = neutralSlotRegistry
    ? neutralSlotRegistry.subscribe(handleSlotChange)
    : () => {};
  const unsubscribeLocalInstances = providerId
    ? subscribeLocalSlotInstances(handleSlotChange)
    : () => {};

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribeSlot();
    unsubscribeNeutralSlot();
    unsubscribeLocalInstances();
    cleanupRegistrations();
  };

  const hasActiveTransformer = (): boolean => removeTransformer !== null;

  return {
    sync,
    dispose,
    hasActiveTransformer,
  };
}
