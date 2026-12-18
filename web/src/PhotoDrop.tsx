import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { ImageAttachment, PhoneTarget } from "../../server/src/protocol.ts";
import { sameTarget, type PhoneToken, type PhoneUpload } from "./useEngine.ts";

/** Photo input shared by the tenta card, the mock card and the composer (Archive/grader.md §2.4, §4.2). */

export type RequestPhoneToken = (target: PhoneTarget) => Promise<PhoneToken>;
export type SubscribePhone = (fn: (u: PhoneUpload) => void) => () => void;

export const imgSrc = (i: ImageAttachment) => `data:${i.mimeType};base64,${i.data}`;

export function readImage(file: File): Promise<ImageAttachment> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const url = reader.result as string;
			resolve({ data: url.slice(url.indexOf(",") + 1), mimeType: file.type || "image/jpeg" });
		};
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

const isImageFile = (f: File) => f.type.startsWith("image/");

/** 📱 button: a popover with a fresh QR code for the phone upload page (a new token each time it opens). */
export function QrButton({ target, requestToken, disabled, title }: { target: PhoneTarget; requestToken: RequestPhoneToken; disabled?: boolean; title?: string }) {
	const [open, setOpen] = useState(false);
	const [token, setToken] = useState<PhoneToken | undefined>();
	const toggle = () => {
		if (open) return setOpen(false);
		setOpen(true);
		setToken(undefined);
		void requestToken(target).then(setToken);
	};
	return (
		<span className="qr-wrap">
			<button type="button" onClick={toggle} disabled={disabled} title={title ?? "Ladda upp från mobilen (QR)"}>
				📱
			</button>
			{open && (
				<div className="qr-popover">
					<div className="qr-head">
						<span className="muted small">Skanna med mobilen (samma wifi)</span>
						<button type="button" className="icon" onClick={() => setOpen(false)} title="Stäng">
							×
						</button>
					</div>
					{!token ? (
						<div className="muted">…</div>
					) : token.error || !token.qr_svg ? (
						<div className="preview-error">{token.error ?? "Ingen QR-kod."}</div>
					) : (
						<>
							<div className="qr-svg" dangerouslySetInnerHTML={{ __html: token.qr_svg }} />
							<div className="muted small qr-url">{token.url}</div>
						</>
					)}
				</div>
			)}
		</span>
	);
}

/**
 * Photo area: Välj bilder (file picker), drag-drop, paste (click the area first), thumbnails with ✕, and an
 * optional 📱 QR whose phone photos (phone_upload for `phone`) are added here.
 */
export function PhotoDrop({
	images,
	onChange,
	disabled,
	phone,
	requestToken,
	subscribePhone,
}: {
	images: ImageAttachment[];
	onChange: (fn: (cur: ImageAttachment[]) => ImageAttachment[]) => void;
	disabled?: boolean;
	phone?: PhoneTarget;
	requestToken?: RequestPhoneToken;
	subscribePhone?: SubscribePhone;
}) {
	const input = useRef<HTMLInputElement>(null);
	const [over, setOver] = useState(false);
	const add = async (files: Iterable<File>) => {
		const imgs = await Promise.all([...files].filter(isImageFile).map(readImage));
		if (imgs.length) onChange((cur) => [...cur, ...imgs]);
	};
	const change = useRef(onChange);
	change.current = onChange;

	const phoneKey = phone ? JSON.stringify(phone) : "";
	useEffect(() => {
		if (!phoneKey || !subscribePhone || disabled) return;
		const target = JSON.parse(phoneKey) as PhoneTarget;
		return subscribePhone((u) => {
			if (sameTarget(u.target, target)) change.current((cur) => [...cur, ...u.images]);
		});
	}, [phoneKey, subscribePhone, disabled]);

	const onDrop = (ev: DragEvent) => {
		ev.preventDefault();
		ev.stopPropagation();
		setOver(false);
		if (!disabled) void add(ev.dataTransfer.files);
	};
	const onPaste = (ev: ClipboardEvent) => {
		const files = [...ev.clipboardData.files].filter(isImageFile);
		if (files.length && !disabled) {
			ev.preventDefault();
			void add(files);
		}
	};

	return (
		<div
			className={`photo-drop ${over ? "over" : ""} ${disabled ? "disabled" : ""}`}
			tabIndex={disabled ? -1 : 0}
			onPaste={onPaste}
			onDragOver={(ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				if (!disabled) setOver(true);
			}}
			onDragLeave={(ev) => {
				ev.stopPropagation();
				if (ev.currentTarget === ev.target) setOver(false);
			}}
			onDrop={onDrop}
		>
			{images.length > 0 && (
				<div className="thumbs pending">
					{images.map((img, i) => (
						<div key={i} className="thumb">
							<img src={imgSrc(img)} alt="" />
							{!disabled && (
								<button type="button" onClick={() => onChange((cur) => cur.filter((_, j) => j !== i))} title="Ta bort">
									×
								</button>
							)}
						</div>
					))}
				</div>
			)}
			{!disabled && (
				<div className="photo-actions">
					<button type="button" onClick={() => input.current?.click()}>
						Välj bilder
					</button>
					{phone && requestToken && <QrButton target={phone} requestToken={requestToken} />}
					<span className="muted small">eller dra hit / klistra in</span>
					<input
						ref={input}
						type="file"
						accept="image/*"
						multiple
						hidden
						onChange={(ev) => {
							if (ev.target.files) void add(ev.target.files);
							ev.target.value = "";
						}}
					/>
				</div>
			)}
		</div>
	);
}
