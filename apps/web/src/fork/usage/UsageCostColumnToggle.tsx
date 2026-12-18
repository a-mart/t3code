/* oxlint-disable t3code/no-untranslated-copy -- fork UI ships in English only */
import * as Schema from "effect/Schema";
import { EyeIcon, EyeOffIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { useLocalStorage } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:fork-usage-hide-cost-column:v1";

/** Persists whether the Cost column in the Usage model breakdown table is hidden. */
export function useForkHideCostColumn() {
  return useLocalStorage(STORAGE_KEY, false, Schema.Boolean);
}

/** Compact toggle button beside the Breakdown switcher to hide or show the Cost column. */
export function ForkUsageCostColumnToggle() {
  const [hidden, setHidden] = useForkHideCostColumn();
  return (
    <div className="ms-auto">
      <Button
        variant="ghost-muted"
        size="compact"
        aria-label={hidden ? "Show cost column" : "Hide cost column"}
        onClick={() => setHidden((prev) => !prev)}
      >
        {hidden ? <EyeIcon aria-hidden /> : <EyeOffIcon aria-hidden />}
        {hidden ? "Show cost" : "Hide cost"}
      </Button>
    </div>
  );
}
