import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Match Pi's input paths without interpreting POSIX paths as Windows drives on Linux. */
export function expandLocalPath(path: string, platform = process.platform): string {
	if (path.startsWith("file://")) return fileURLToPath(path);
	if (path.startsWith("~/") || (platform === "win32" && path.startsWith("~\\"))) {
		return join(homedir(), path.slice(2));
	}
	if (platform === "win32" && !path.includes("\\")) {
		// Git Bash, WSL and Cygwin, respectively. Leave UNC paths alone.
		const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])\/(.*)$/i.exec(path);
		if (drive) return `${drive[1]!.toUpperCase()}:\\${drive[2]!.replaceAll("/", "\\")}`;
	}
	return path;
}
