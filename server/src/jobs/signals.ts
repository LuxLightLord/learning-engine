/** Dependency-free bridge between job tools and the runner (avoids import cycles). */

export interface FinishData {
	report: string;
	uncertainties: string[];
}

const finished = new Map<string, FinishData>();
let queueChanged: () => void = () => {};

/** Called by finish_job. */
export function markFinished(jobId: string, data: FinishData): void {
	finished.set(jobId, data);
}

/** Called by the runner after a session ends. */
export function takeFinished(jobId: string): FinishData | undefined {
	const d = finished.get(jobId);
	finished.delete(jobId);
	return d;
}

export function isFinished(jobId: string): boolean {
	return finished.has(jobId);
}

export function onQueueChanged(fn: () => void): void {
	queueChanged = fn;
}

/** Called by queue_import (and retries) so the runner re-broadcasts state / picks up work. */
export function notifyQueueChanged(): void {
	queueChanged();
}
