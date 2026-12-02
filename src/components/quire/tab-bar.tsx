import { X } from "lucide-react";
import { appUrl } from "@/lib/app-url";
import type { DocumentTab } from "@/lib/tabs";

export function TabBar({
  tabs,
  activeId,
  onActivate,
  onClose,
}: {
  tabs: DocumentTab[];
  activeId: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
}) {
  return (
    <div className="q-tab-row">
      <img className="q-logo" src={appUrl("/quill-logo.png")} alt="Quill" />
      <div className="q-tabs" role="tablist" aria-label="Open PDFs">
        {tabs.map((tab) => {
          const active = tab.id === activeId;
          return (
            <div
              key={tab.id}
              className="q-tab"
              role="tab"
              aria-selected={active}
              data-active={active || undefined}
              data-dirty={tab.dirty || undefined}
            >
              {tab.dirty ? <span className="q-tab-dirty" title="Unsaved changes" /> : null}
              <button
                type="button"
                className="q-tab-select"
                title={tab.name}
                onClick={() => onActivate(tab.id)}
              >
                <span className="q-tab-name">{tab.name}</span>
                {tab.dirty ? <span className="q-sr">Unsaved changes</span> : null}
              </button>
              <button
                type="button"
                className="q-tab-close"
                aria-label={`Close ${tab.name}`}
                onClick={() => onClose(tab.id)}
              >
                <X size={14} strokeWidth={1.75} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
