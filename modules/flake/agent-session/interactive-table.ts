import { spawnSync } from "node:child_process";
import { fstatSync, writeSync } from "node:fs";
import { emitKeypressEvents } from "node:readline";
import { displayText, styleText } from "./runtime.ts";
import type { ColorMode } from "./types.ts";

/** Observe terminal layout without changing settings. */
export function observableTerminal(): { columns: number; rows: number } | undefined {
	if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY || process.env.TERM === "dumb") return;
	try {
		const devices = [0, 1, 2].map((fd) => { const stat = fstatSync(fd); return `${stat.dev}:${stat.ino}:${stat.rdev}`; });
		if (!devices.every((device) => device === devices[0])) return;
		const options = { stdio: ["inherit", "pipe", "pipe"] as ["inherit", "pipe", "pipe"], encoding: "utf8" as const, timeout: 1000 };
		const modes = spawnSync("stty", ["-a"], options);
		if (modes.status !== 0 || !["echo", "icanon", "opost", "onlcr"].every((mode) => new RegExp(`(?:^|[\\s;])${mode}(?=$|[\\s;])`).test(modes.stdout))) return;
		const size = spawnSync("stty", ["size"], options);
		if (size.status !== 0 || !/^\d+\s+\d+\s*$/.test(size.stdout)) return;
		const [rows, columns] = size.stdout.trim().split(/\s+/).map(Number);
		return rows > 0 && columns > 0 ? { rows, columns } : undefined;
	} catch { return; }
}

export function interactiveTableAvailable(): boolean {
	const size = observableTerminal();
	return Boolean(size && size.columns >= 64 && size.rows >= 10 && typeof process.stdin.setRawMode === "function");
}

export interface TableView {
	title: string;
	headers: string[];
	rows: string[][];
	footer: string;
	detail?: string;
	cellColor?: (row: number, column: number) => number | undefined;
}

/** Terminal surface only: the caller owns selection, decisions and effects. */
export class InteractiveTable {
	private cursor = 0;
	private active = false;

	private readonly view: (row: number) => TableView;

	private readonly color: ColorMode;

	constructor(view: (row: number) => TableView, color: ColorMode = "auto") {
		this.view = view;
		this.color = color;
	}

	open(): void {
		this.active = true;
		writeSync(1, "\x1b[?1049h\x1b[?25l");
		process.stdout.on("resize", this.draw);
	}

	close(): void {
		if (!this.active) return;
		this.active = false;
		process.stdout.off("resize", this.draw);
		writeSync(1, "\x1b[?25h\x1b[?1049l");
	}

	draw = (): void => {
		if (!this.active) return;
		let view = this.view(this.cursor);
		if (this.cursor >= view.rows.length) {
			this.cursor = Math.max(0, view.rows.length - 1);
			view = this.view(this.cursor);
		}
		const { title, headers, rows, footer, detail, cellColor } = view;
		const columns = Math.max(1, (process.stdout.columns || 80) - 1);
		const height = Math.max(1, (process.stdout.rows || 24) - 6);
		const safe = (value: string) => displayText(value).replace(/[\r\n]/g, " ");
		const fit = (value: string, width: number) => value.length > width ? value.slice(0, Math.max(0, width - 1)) + "~" : value;
		const cleanRows = rows.map((row) => row.map(safe));
		const widths = headers.map((header, i) => Math.max(header.length, ...cleanRows.map((row) => row[i]!.length)));
		const needed = () => widths.reduce((sum, width) => sum + width + 2, 0);
		while (needed() > columns) {
			const room = widths.map((width, i) => width - headers[i]!.length);
			const most = Math.max(...room);
			if (most <= 0) break;
			widths[room.indexOf(most)]!--;
		}
		const paint = (text: string, code?: number) => code === undefined ? text : styleText(text, code, this.color);
		const bar = (text: string) => paint(fit(safe(text), columns).padEnd(columns), 7);
		const line = (values: string[], color?: (column: number) => number | undefined) => {
			const cells = values.map((value, i) => fit(value, widths[i]!).padEnd(widths[i]!));
			return needed() > columns ? fit(cells.join("  "), Math.max(1, columns - 2))
				: cells.map((cell, i) => paint(cell, color?.(i))).join("  ");
		};
		const start = Math.max(0, this.cursor - height + 1);
		const body = cleanRows.slice(start, start + height).map((row, i) => {
			const index = start + i;
			const focused = index === this.cursor;
			return (focused ? paint("> ", 36) : "  ") + line(row, (column) => cellColor?.(index, column) ?? (focused ? 1 : undefined));
		});
		const screen = [bar(title), "", `  ${line(headers, () => 36)}`, ...body,
			...Array<string>(height - body.length).fill(""), "", paint(fit(safe(detail ?? ""), columns), 2), bar(footer)];
		writeSync(1, "\x1b[H\x1b[2J" + screen.join("\r\n"));
	};

	choose(onKey: (key: string, row: number, text?: string) => boolean, textEntry: () => boolean = () => false): Promise<void> {
		const input = process.stdin;
		emitKeypressEvents(input);
		return new Promise((resolve, reject) => {
			const stop = (error?: unknown) => {
				input.off("keypress", keypress);
				input.off("end", end);
				input.off("error", stop);
				try { input.setRawMode(false); } finally { input.pause(); }
				if (error) reject(error); else resolve();
			};
			const end = () => stop();
			const keypress = (text: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean }) => {
				try {
					if (key.ctrl && key.name === "c") return stop();
					if (textEntry()) {
						if (onKey(key.name ?? "", this.cursor, key.ctrl || key.meta ? undefined : text)) return stop();
					} else if (key.name === "up") this.cursor = Math.max(0, this.cursor - 1);
					else if (key.name === "down") this.cursor = Math.min(Math.max(0, this.view(this.cursor).rows.length - 1), this.cursor + 1);
					else if (onKey(key.name ?? text ?? "", this.cursor)) return stop();
					this.draw();
				} catch (error) { stop(error); }
			};
			input.setRawMode(true);
			input.on("keypress", keypress);
			input.once("end", end);
			input.once("error", stop);
			try {
				this.draw();
				input.resume();
			} catch (error) { stop(error); }
		});
	}
}
