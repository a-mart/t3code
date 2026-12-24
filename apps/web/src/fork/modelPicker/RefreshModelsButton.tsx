/* oxlint-disable t3code/no-untranslated-copy -- fork UI ships in English only */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { RefreshIcon } from "../../components/ui/refresh-icon";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function RefreshModelsButtonInner(props: { readonly environmentId: EnvironmentId }) {
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(props.environmentId),
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "Refresh models",
  });
  const refreshingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);

  if (!canRefresh) return null;

  const refresh = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    await refreshProviders({
      environmentId: props.environmentId,
      input: { refreshModels: true, reloadSecrets: true },
    });
    refreshingRef.current = false;
    setRefreshing(false);
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant="ghost-muted"
          size="icon-sm"
          aria-label={refreshing ? "Refreshing models" : "Refresh models"}
          aria-busy={refreshing}
          disabled={refreshing}
          onClick={() => void refresh()}
        >
          <RefreshIcon size="sm" refreshing={refreshing} />
        </Button>
      }
      label={refreshing ? "Refreshing models..." : "Refresh models"}
      side="top"
    />
  );
}

/** Refreshes provider status and model catalogs directly from the model picker footer. */
export function ForkRefreshModelsButton(props: { readonly environmentId: EnvironmentId | null }) {
  if (props.environmentId === null) return null;
  return <RefreshModelsButtonInner environmentId={props.environmentId} />;
}
