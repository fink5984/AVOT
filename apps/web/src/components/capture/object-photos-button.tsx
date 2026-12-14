"use client";

import { useRef } from "react";
import { Images } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { OBJECT_ACCEPT } from "@/lib/capture/object-upload";

/** "תמונות חפצים": opens the file chooser in place (on a phone it also offers the camera). */
export function ObjectPhotosButton({
  onFiles,
  iconLabel,
  size = "md",
  className,
}: {
  onFiles: (files: FileList) => void;
  /** set = an icon only button with this name, as in the item's header */
  iconLabel?: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {iconLabel ? (
        <IconButton label={iconLabel} size={size} onClick={() => input.current?.click()}>
          <Images />
        </IconButton>
      ) : (
        <Button size={size} variant="secondary" icon={<Images />} className={className} onClick={() => input.current?.click()}>
          תמונות חפצים
        </Button>
      )}
      <input
        ref={input}
        type="file"
        multiple
        accept={OBJECT_ACCEPT}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        data-testid="object-files"
        onChange={(e) => {
          if (e.target.files?.length) onFiles(e.target.files);
          // the list is read synchronously up to here; the same files can be chosen again
          setTimeout(() => (e.target.value = ""), 0);
        }}
      />
    </>
  );
}
