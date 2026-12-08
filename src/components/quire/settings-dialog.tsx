import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { ImagePageChoice } from "@/lib/image-drop";
import {
  forgetImagePageChoice,
  imagePageChoiceLabel,
  readImagePageChoice,
} from "@/lib/image-page-pref";

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [choice, setChoice] = useState<ImagePageChoice | null>(null);

  useEffect(() => {
    if (open) setChoice(readImagePageChoice());
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="q-overlay" />
        <Dialog.Content className="q-dialog">
          <Dialog.Title asChild>
            <h2>Settings</h2>
          </Dialog.Title>
          <Dialog.Description>Page size for images you drop.</Dialog.Description>
          <p>{imagePageChoiceLabel(choice)}</p>
          <div className="q-dialog-actions">
            <button
              type="button"
              className="q-btn"
              disabled={!choice}
              onClick={() => {
                forgetImagePageChoice();
                setChoice(null);
              }}
            >
              Ask each time
            </button>
            <button type="button" className="q-btn primary" onClick={onClose}>
              Close
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
