import { useState } from "preact/hooks";

interface ConfirmButtonProps {
  label: string;
  confirmLabel?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  onConfirm: () => void;
}

/**
 * Two-step inline confirmation button for destructive or irreversible actions.
 * Avoids jarring browser confirm() modals while preventing accidental single-click loss.
 */
export function ConfirmButton({
  label,
  confirmLabel,
  className = "btn btn--sm btn--danger",
  disabled = false,
  title,
  onConfirm,
}: ConfirmButtonProps) {
  const [armed, setArmed] = useState(false);

  if (!armed) {
    return (
      <button
        type="button"
        class={className}
        disabled={disabled}
        title={title}
        onClick={() => setArmed(true)}
      >
        {label}
      </button>
    );
  }

  return (
    <fieldset class="confirm-inline" aria-label={`Confirm ${label}`}>
      <button
        type="button"
        class="btn btn--sm btn--danger-solid"
        disabled={disabled}
        onClick={() => {
          setArmed(false);
          onConfirm();
        }}
      >
        {confirmLabel ?? `Confirm ${label.toLowerCase()}`}
      </button>
      <button type="button" class="btn btn--sm btn--ghost" onClick={() => setArmed(false)}>
        Cancel
      </button>
    </fieldset>
  );
}
