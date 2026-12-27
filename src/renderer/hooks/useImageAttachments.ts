// useImageAttachments — shared image-attachment state for helper input surfaces
// (BugReportOverlay floating dialog + SettingsHelperInbox inline entry).
//
// Reserve a slot before reading so previews keep selection order. A removed
// slot cannot be resurrected by a late FileReader. Only ready images leave
// the hook, and callers can hold submission until every read settles.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, ClipboardEvent } from 'react';

import { ALLOWED_IMAGE_MIME_TYPES, USER_IMAGE_ATTACHMENT_MAX_BYTES } from '../../shared/fileTypes';
import type { ImageAttachment } from '@/components/SimpleChatInput';

export interface UseImageAttachmentsOptions {
    /** Maximum number of attached images. Default 5. */
    maxImages?: number;
    /** Maximum per-image byte size. Default 10 MiB. */
    maxImageSize?: number;
}

export interface UseImageAttachmentsResult {
    images: ImageAttachment[];
    reading: boolean;
    /** Add a single file. Silently ignored if it fails MIME/size/count checks. */
    addFile: (file: File) => void;
    /** Add multiple files. Convenience wrapper. */
    addFiles: (files: Iterable<File>) => void;
    /** Remove by id. */
    removeAt: (id: string) => void;
    /** Remove all. */
    clear: () => void;
    /** Whether a drag is currently over the drop target. */
    isDragging: boolean;
    /** Spread onto any container element to accept drag-and-drop image files. */
    dragHandlers: {
        onDragOver: (e: DragEvent) => void;
        onDragLeave: (e: DragEvent) => void;
        onDrop: (e: DragEvent) => void;
    };
    /** Pass to textarea/input `onPaste` to accept clipboard images. */
    pasteHandler: (e: ClipboardEvent) => void;
}

const DEFAULT_MAX_IMAGES = 5;
const DEFAULT_MAX_IMAGE_SIZE = USER_IMAGE_ATTACHMENT_MAX_BYTES;

function makeId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

export function useImageAttachments(
    options: UseImageAttachmentsOptions = {},
): UseImageAttachmentsResult {
    const maxImages = options.maxImages ?? DEFAULT_MAX_IMAGES;
    const maxImageSize = options.maxImageSize ?? DEFAULT_MAX_IMAGE_SIZE;

    const [slots, setSlots] = useState<ImageAttachment[]>([]);
    const images = useMemo(() => slots.filter(slot => !!slot.preview), [slots]);
    const [isDragging, setIsDragging] = useState(false);
    const countRef = useRef(0);
    useEffect(() => { countRef.current = slots.length; }, [slots.length]);

    const addFile = useCallback((file: File) => {
        if (countRef.current >= maxImages) return;
        if (!ALLOWED_IMAGE_MIME_TYPES.includes(file.type)) return;
        if (file.size > maxImageSize) return;
        countRef.current += 1;
        const id = makeId();
        setSlots(prev => [...prev, { id, file, preview: '' }]);
        const reader = new FileReader();
        reader.onloadend = () => {
            const preview = reader.result;
            setSlots(prev => typeof preview === 'string' && preview
                ? prev.map(slot => slot.id === id ? { ...slot, preview } : slot)
                : prev.filter(slot => slot.id !== id));
        };
        reader.readAsDataURL(file);
    }, [maxImages, maxImageSize]);

    const addFiles = useCallback((files: Iterable<File>) => {
        for (const file of files) addFile(file);
    }, [addFile]);

    const removeAt = useCallback((id: string) => {
        setSlots(prev => prev.filter(slot => slot.id !== id));
    }, []);

    const clear = useCallback(() => {
        countRef.current = 0;
        setSlots([]);
    }, []);

    const onDragOver = useCallback((e: DragEvent) => {
        e.preventDefault();
        setIsDragging(true);
    }, []);

    const onDragLeave = useCallback((e: DragEvent) => {
        e.preventDefault();
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setIsDragging(false);
        }
    }, []);

    const onDrop = useCallback((e: DragEvent) => {
        e.preventDefault();
        setIsDragging(false);
        const files: File[] = [];
        for (const file of Array.from(e.dataTransfer.files)) {
            if (file.type.startsWith('image/')) files.push(file);
        }
        if (files.length > 0) addFiles(files);
    }, [addFiles]);

    const pasteHandler = useCallback((e: ClipboardEvent) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const item of Array.from(items)) {
            if (item.kind === 'file') {
                const file = item.getAsFile();
                if (file && file.type.startsWith('image/')) {
                    e.preventDefault();
                    addFile(file);
                    return;
                }
            }
        }
    }, [addFile]);

    return {
        images,
        reading: slots.length !== images.length,
        addFile,
        addFiles,
        removeAt,
        clear,
        isDragging,
        dragHandlers: { onDragOver, onDragLeave, onDrop },
        pasteHandler,
    };
}
