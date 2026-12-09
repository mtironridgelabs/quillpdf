import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { ImagePageChoice } from "@/lib/image-drop";

const CHOICES: Array<{ id: ImagePageChoice; label: string; detail: string; insertOnly?: boolean }> = [
  {
    id: "letter",
    label: "Letter, fit the image",
    detail: "Scale each image onto a letter page. Wide images use a landscape page.",
  },
  {
    id: "image",
    label: "Match the image",
    detail: "Each page is the size of its image.",
  },
  {
    id: "match",
    label: "Match the existing pages",
    detail: "Use this PDF's page size. Wide images turn that page sideways.",
    insertOnly: true,
  },
];

export function ImagePageDialog({
  open,
  inserting,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  inserting: boolean;
  onCancel: () => void;
  onConfirm: (choice: ImagePageChoice, remember: boolean) => void;
}) {
  const [choice, setChoice] = useState<ImagePageChoice>("letter");
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    if (!open) return;
    setChoice("letter");
    setRemember(false);
  }, [open]);

  const options = CHOICES.filter((option) => inserting || !option.insertOnly);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onCancel()}>
      <Dialog.Portal>
        <Dialog.Overlay className="q-overlay" />
        <Dialog.Content className="q-dialog">
          <Dialog.Title asChild>
            <h2>Page size</h2>
          </Dialog.Title>
          <Dialog.Description>Quill will make one page for each image.</Dialog.Description>
          <div className="q-options" role="radiogroup" aria-label="Page size">
            {options.map((option) => (
              <label key={option.id} className="q-option">
                <input
                  type="radio"
                  name="image-page-size"
                  value={option.id}
                  checked={choice === option.id}
                  onChange={() => setChoice(option.id)}
                />
                <span>
                  {option.label}
                  <small>{option.detail}</small>
                </span>
              </label>
            ))}
          </div>
          <label className="q-remember">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
            />
            Remember my choice
          </label>
          <div className="q-dialog-actions">
            <button type="button" className="q-btn" onClick={onCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="q-btn primary"
              onClick={() => onConfirm(choice, remember)}
            >
              {inserting ? "Insert pages" : "Create PDF"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
