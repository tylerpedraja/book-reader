// Renting a RunPod GPU for the audiobook maker: create one pod, set it up (pod_setup.sh), reach its
// llama-server through an ssh tunnel and run voice_worker.py over ssh, then delete the pod.
// The RunPod key stays in runpodctl's own config on this computer; nothing secret goes to the pod.
import { spawn, execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface PodConfig {
  runpodctl: string;     // runpodctl.exe (key in %USERPROFILE%\.runpod\config.toml)
  sshKey: string;        // the key runpodctl registered with RunPod
  gpus: string[];        // tried in order, secure cloud
  image: string;
  idleMinutes: number;   // the pod deletes itself when nothing has happened for this long
  maxHours: number;      // ...or after this long in all
}
export interface Pod { id: string; ip: string; port: number; gpu: string; pricePerHr: number; started: number }

const run = (cmd: string, args: string[], input?: string, timeoutMin = 15) => new Promise<string>((ok, fail) => {
  const p = execFile(cmd, args, { maxBuffer: 64e6, timeout: timeoutMin * 60e3 }, (e, out, err) => (e ? fail(new Error(`${path.basename(cmd)} ${args.slice(0, 2).join(" ")}: ${String(err || e.message).slice(-800)}${out ? `\n${String(out).slice(-1500)}` : ""}`)) : ok(out)));
  if (input !== undefined) { p.stdin!.end(input); }
});
const json = (s: string) => JSON.parse(s.slice(s.search(/[[{]/)));

/** The first {ip, port} for the pod's port 22 found anywhere in runpodctl's answer. */
function sshAddress(v: unknown): { ip: string; port: number } | undefined {
  if (!v || typeof v !== "object") return;
  const o = v as Record<string, unknown>;
  const ip = o.ip ?? o.publicIp ?? o.host;
  const port = o.port ?? o.publicPort ?? o.externalPort;
  const priv = o.privatePort ?? o.internalPort ?? 22;
  if (typeof ip === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(ip) && Number(port) > 0 && Number(priv) === 22) return { ip, port: Number(port) };
  for (const x of Object.values(o)) { const a = sshAddress(x); if (a) return a; }
}

export class PodRunner {
  pod?: Pod;
  private tunnel?: ChildProcess;
  private keepalive?: NodeJS.Timeout;
  private cfg: PodConfig;
  private stateFile: string;
  private log: (...a: unknown[]) => void;
  constructor(cfg: PodConfig, stateFile: string, log: (...a: unknown[]) => void) { this.cfg = cfg; this.stateFile = stateFile; this.log = log; }
  private get knownHosts() { return path.join(path.dirname(this.stateFile), "pod_known_hosts"); }

  private sshArgs(p: Pod) {
    return ["-i", this.cfg.sshKey, "-p", String(p.port), "-o", "StrictHostKeyChecking=no", "-o", `UserKnownHostsFile=${this.knownHosts}`,
      "-o", "LogLevel=ERROR", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=6", `root@${p.ip}`];
  }
  ssh(cmd: string, input?: string, timeoutMin = 15) { return run("ssh", [...this.sshArgs(this.pod!), cmd], input, timeoutMin); }
  /** A long-running command on the pod, its stdin/stdout ours. */
  spawnRemote(cmd: string) { return spawn("ssh", [...this.sshArgs(this.pod!), cmd], { stdio: ["pipe", "pipe", "inherit"] }); }

  /** A pod left from before (the server stopped mid-book): delete it so it doesn't bill. */
  async cleanUpLeftover() {
    try {
      const old = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as Pod;
      fs.rmSync(this.stateFile, { force: true });
      this.log(`pod: deleting the one left from before (${old.id})`);
      await run(this.cfg.runpodctl, ["pod", "delete", old.id]).catch(() => {});
    } catch { /* none */ }
    fs.rmSync(this.stateFile, { force: true });
  }

  /** A ready pod: llama-server up and tunnelled to localPort. Creates and sets one up if needed. */
  async ensure(localPort: number, setupScript: string, workerScript: string) {
    if (!this.pod) await this.create();
    const p = this.pod!;
    // the watchdog deletes the pod when this stops (desktop gone, or work over); it runs through setup too, which can pass 20 min
    this.keepalive ??= setInterval(() => { if (this.pod) this.ssh("touch /workspace/br/alive").catch(() => {}); }, 120_000);
    // set up (or just restart llama after a reconnect); the script is safe to run again. It runs detached
    // on the pod with its own log, so a dropped ssh connection can't kill it; we read the log until it ends.
    const t0 = Date.now();
    await this.ssh("mkdir -p /workspace/br && cat > /workspace/br/setup.sh", setupScript.replace(/\r/g, ""));
    await this.ssh(`cd /workspace/br && rm -f setup.log && ( setsid nohup bash -c 'bash setup.sh ${this.cfg.idleMinutes} ${this.cfg.maxHours}; echo SETUP-EXIT $?' > setup.log 2>&1 < /dev/null & )`);
    let tail = "", misses = 0;
    for (;;) {
      await new Promise((ok) => setTimeout(ok, 10_000));
      try { tail = await this.ssh("tail -c 3000 /workspace/br/setup.log", undefined, 2); misses = 0; }
      catch (e) { if (++misses >= 12) throw new Error(`pod setup: lost the pod (${e instanceof Error ? e.message.slice(-300) : e})`); continue; }
      if (tail.includes("POD-READY")) break;
      if (/SETUP-EXIT \d+/.test(tail)) {
        // the step logs say why (the setup log alone often just says which line)
        const logs = await this.ssh("cd /workspace/br && for f in model.log llama.log apt.log pip.log build.log voice-models.log; do [ -s $f ] && { echo \"--- $f\"; tail -n 8 $f; }; done; df -h /workspace | tail -1", undefined, 2).catch(() => "");
        throw new Error(`pod setup failed:\n${tail.slice(-1500)}\n${logs.slice(-2500)}`);
      }
      if (Date.now() - t0 > 50 * 60e3) throw new Error(`pod setup took over 50 min:\n${tail.slice(-1500)}`);
    }
    this.log(`pod: set up in ${Math.round((Date.now() - t0) / 1000)} s`);
    await this.ssh("cat > /workspace/br/voice_worker.py", fs.readFileSync(workerScript, "utf8"));
    if (!this.tunnel || this.tunnel.exitCode !== null) {
      this.tunnel = spawn("ssh", ["-N", "-L", `${localPort}:127.0.0.1:8080`, ...this.sshArgs(p)], { stdio: "ignore" });
      await new Promise((ok) => setTimeout(ok, 3000));
    }
    this.log(`pod: ready (${p.gpu}, $${p.pricePerHr}/h, ${Math.round((Date.now() - p.started) / 60e3)} min since created)`);
  }

  /** Where to ask: the preferred GPUs in stock, then any other in stock with 20+ GB at up to $1.20/h, cheapest first,
   *  each at a datacenter that has it (RunPod refuses a request that doesn't name one, even with stock). */
  private async candidates(): Promise<{ gpu: string; dc?: string }[]> {
    try {
      type G = { gpuId: string; secureCloud: boolean; securePricePerHr: number | null; memoryInGb: number; dataCenterAvailability?: { dataCenterId: string }[] };
      const list = json(await run(this.cfg.runpodctl, ["gpu", "list", "-o", "json"])) as G[];
      const ok = list.filter((g) => g.secureCloud && g.memoryInGb >= 20 && (g.securePricePerHr ?? 99) <= 1.2 && g.dataCenterAvailability?.length);
      const rank = (g: G) => { const i = this.cfg.gpus.indexOf(g.gpuId); return i >= 0 ? i - 100 : g.securePricePerHr!; };
      const out = ok.sort((a, b) => rank(a) - rank(b)).flatMap((g) => g.dataCenterAvailability!.map((d) => ({ gpu: g.gpuId, dc: d.dataCenterId })));
      if (out.length) return out;
    } catch (e) { this.log("pod: couldn't read RunPod's stock:", e); }
    return this.cfg.gpus.map((gpu) => ({ gpu }));
  }

  private async create() {
    const errors: string[] = [];
    // secure cloud only: community pods get a public ssh port only on public-ip machines, which the api can't ask for
    const cloud = "SECURE";
    for (const { gpu, dc } of await this.candidates()) {
      let id = "";
      try {
        this.log(`pod: asking for ${gpu}${dc ? ` in ${dc}` : ""}`);
        const out = await run(this.cfg.runpodctl, ["pod", "create", "--image", this.cfg.image, "--gpu-id", gpu, "--cloud-type", cloud, ...(dc ? ["--data-center-ids", dc] : []),
          "--container-disk-in-gb", "80", "--name", "book-reader-audiobook", "--ports", "22/tcp", "-o", "json"], undefined, 3);
        const j = json(out) as Record<string, unknown>;
        id = String(j.id ?? "");
        if (!id) throw new Error(`no pod id in: ${out.slice(0, 400)}`);
        const price = Number(j.costPerHr ?? j.adjustedCostPerHr ?? 0);
        const started = Date.now();
        // remembered at once, so a server stopped while waiting still deletes it next start
        fs.writeFileSync(this.stateFile, JSON.stringify({ id, ip: "", port: 0, gpu, pricePerHr: price, started }));
        fs.rmSync(this.knownHosts, { force: true }); // a new pod: forget the last one's host key (addresses get reused)
        // runpodctl's own --wait misses ports that 'pod get' already shows: wait here until ssh itself answers
        while (Date.now() - started < 20 * 60e3) {
          await new Promise((ok) => setTimeout(ok, 15_000));
          const addr = sshAddress(json(await run(this.cfg.runpodctl, ["pod", "get", id, "-o", "json"]).catch(() => "{}")));
          if (!addr) continue;
          this.pod = { id, ...addr, gpu, pricePerHr: price, started };
          try { await this.ssh("true", undefined, 1); } catch { continue; }
          fs.writeFileSync(this.stateFile, JSON.stringify(this.pod));
          this.log(`pod: ${id} on ${gpu} at ${addr.ip}:${addr.port} after ${Math.round((Date.now() - started) / 60e3)} min`);
          return;
        }
        throw new Error(`pod ${id} had no ssh after 20 min`);
      } catch (e) {
        const m = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        errors.push(`${gpu} ${cloud}: ${m}`);
        const stray = id || /\b([a-z0-9]{12,16})\b/.exec(m)?.[1];
        if (stray && /pod/i.test(m + id)) await run(this.cfg.runpodctl, ["pod", "delete", stray]).catch(() => {});
        this.pod = undefined;
      }
    }
    throw new Error(`no RunPod GPU to be had: ${errors.slice(-3).join(" | ")}`);
  }

  /** Delete the pod (work over). Returns what it cost, roughly. */
  async release() {
    clearInterval(this.keepalive); this.keepalive = undefined;
    this.tunnel?.kill(); this.tunnel = undefined;
    const p = this.pod;
    if (!p) return 0;
    this.pod = undefined;
    await run(this.cfg.runpodctl, ["pod", "delete", p.id]).catch((e) => this.log("pod: delete failed (its watchdog will):", e));
    fs.rmSync(this.stateFile, { force: true });
    const usd = ((Date.now() - p.started) / 3600e3) * p.pricePerHr;
    this.log(`pod: ${p.id} deleted after ${Math.round((Date.now() - p.started) / 60e3)} min, about $${usd.toFixed(2)}`);
    return usd;
  }
}
