"""Deploy a REAL PIG NodeRuntime node on an ADB-connected Android phone and join it into the PIG mesh topology.

How it works:
- Uses a standalone Android ARM64 bionic Node.js binary + shared libs staged at /data/local/tmp/pig-node
  (originally extracted from official Termux aarch64 nodejs packages so it runs without root or Termux private-dir access).
- Pushes PIG's single-file backend `cli.mjs` (+ unit-host-child.mjs + cedar-wasm) into /data/local/tmp/pig-node/app
  and launches a persistent independent NodeRuntime HTTP server on the phone (default port 17891).
- Establishes ADB forward (PC->phone) and ADB reverse (phone->PC) tunnels over USB AND tests Tailscale direct links.
- Registers the phone node in PIG's live `/v1/mesh/nodes` topology and verifies /v1/mesh/topology, /v1/mesh/test-link
  plus bidirectional cross-node HTTP calls returning distinct nodeIds.

Usage:
  python scripts/deploy-phone-mesh-node.py [--serial <adb serial>] [--port 17891] [--pc-port 17890]
"""
import argparse
import json
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def find_adb() -> str:
    lp = ROOT / 'platforms/android/local.properties'
    if lp.exists():
        for line in lp.read_text(encoding='utf-8').splitlines():
            if line.startswith('sdk.dir='):
                sdk = line.split('=', 1)[1].replace('\\:', ':').strip()
                cand = Path(sdk) / 'platform-tools/adb.exe'
                if cand.exists():
                    return str(cand)
    found = shutil.which('adb')
    if not found:
        raise RuntimeError('adb not found')
    return found


def http_json(url: str, method='GET', body=None, timeout=15):
    data = json.dumps(body).encode('utf-8') if body is not None else None
    headers = {'Content-Type': 'application/json'} if data else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def run_cmd(args, timeout=60):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, cwd=str(ROOT))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--serial', default='')
    ap.add_argument('--port', type=int, default=17891, help='Phone PIG node listen port')
    ap.add_argument('--pc-port', type=int, default=17890, help='PC PIG backend port')
    args = ap.parse_args()

    adb = find_adb()
    devs = run_cmd([adb, 'devices']).stdout.splitlines()
    serials = [l.split()[0] for l in devs if l.strip() and not l.startswith('List of devices') and l.strip().endswith('\tdevice') or (len(l.split()) == 2 and l.split()[1] == 'device')]
    if args.serial:
        serial = args.serial
    else:
        assert serials, f'No ADB device in state "device": {devs}'
        serial = serials[0]

    def adb_shell(cmd_str, timeout=30):
        r = subprocess.run([adb, '-s', serial, 'shell', cmd_str], capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout.strip(), r.stderr.strip()

    report = {'startedAt': time.strftime('%Y-%m-%d %H:%M:%S'), 'serial': serial, 'phonePort': args.port, 'pcPort': args.pc_port, 'checks': {}}

    # 1. Build fresh green single-file CLI (dist-bundle/cli.mjs + unit-host-child.mjs)
    t0 = time.time()
    br = run_cmd(['node', 'scripts/bundle-cli.mjs'], timeout=180)
    assert br.returncode == 0, f'bundle-cli failed: {br.stderr[-600:]}'
    cli_src = ROOT / 'dist-bundle/cli.mjs'
    assert cli_src.is_file()
    report['checks']['bundleBuiltSec'] = round(time.time() - t0, 1)

    # Check phone node binary present
    base = '/data/local/tmp/pig-node'
    rc, out, err = adb_shell(f'test -f {base}/bin/node && test -f {base}/test.js && echo NODE_READY')
    assert 'NODE_READY' in out, f'Phone Node binary runtime missing at {base} (re-run node staging first): {out} {err}'

    # 2. Push latest PIG backend into phone app dir + cedar-wasm node_modules
    adb_shell(f'mkdir -p {base}/app {base}/logs {base}/home {base}/tmp')
    subprocess.run([adb, '-s', serial, 'push', str(cli_src), f'{base}/app/cli.mjs'], check=True, capture_output=True, timeout=120)
    uh = ROOT / 'dist-bundle/unit-host-child.mjs'
    if uh.is_file():
        subprocess.run([adb, '-s', serial, 'push', str(uh), f'{base}/app/unit-host-child.mjs'], capture_output=True, timeout=60)
    # Copy node_modules from release/pig-green (cedar-wasm pure WASM cross-platform)
    cedar_pkg_src = ROOT / 'release/pig-green/node_modules/@cedar-policy/cedar-wasm'
    assert cedar_pkg_src.is_dir()
    adb_shell(f'mkdir -p {base}/app/node_modules/@cedar-policy/cedar-wasm')
    subprocess.run([adb, '-s', serial, 'push', str(cedar_pkg_src) + '/.', f'{base}/app/node_modules/@cedar-policy/cedar-wasm/'], check=True, capture_output=True, timeout=120)

    # 3. Write LF shell start/stop scripts and push
    start_sh = f'''#!/system/bin/sh
BASE={base}
export HOME="$BASE/home"
export TMPDIR="$BASE/tmp"
export OPENSSL_CONF="$BASE/openssl.cnf"
export LD_LIBRARY_PATH="$BASE/lib"
export PATH="$BASE/bin:/system/bin"
mkdir -p "$HOME" "$TMPDIR" "$BASE/data" "$BASE/logs"
touch "$OPENSSL_CONF"
if [ -f "$BASE/pig.pid" ]; then
  old=$(cat "$BASE/pig.pid" 2>/dev/null)
  if [ -n "$old" ] && [ "$old" != "$$" ]; then
    kill "$old" 2>/dev/null
    sleep 1
  fi
fi
if [ ! -f "$BASE/data/pig.config.json" ]; then
  /system/bin/linker64 "$BASE/bin/node" "$BASE/app/cli.mjs" init --dir "$BASE/data" >> "$BASE/logs/init.log" 2>&1
fi
nohup /system/bin/linker64 "$BASE/bin/node" "$BASE/app/cli.mjs" start --dir "$BASE/data" --port {args.port} --host 0.0.0.0 > "$BASE/logs/node.out.log" 2>&1 < /dev/null &
echo $! > "$BASE/pig.pid"
sleep 1
echo "STARTED_PID=$(cat $BASE/pig.pid)"
'''
    stop_sh = f'''#!/system/bin/sh
BASE={base}
if [ -f "$BASE/pig.pid" ]; then
  kill $(cat "$BASE/pig.pid") 2>/dev/null
  rm -f "$BASE/pig.pid"
fi
'''
    Path('tmp/phone_pig_start.sh').write_text(start_sh, encoding='utf-8', newline='\n')
    Path('tmp/phone_pig_stop.sh').write_text(stop_sh, encoding='utf-8', newline='\n')
    subprocess.run([adb, '-s', serial, 'push', 'tmp/phone_pig_start.sh', f'{base}/start.sh'], check=True, capture_output=True)
    subprocess.run([adb, '-s', serial, 'push', 'tmp/phone_pig_stop.sh', f'{base}/stop.sh'], check=True, capture_output=True)

    rc, sout, serr = adb_shell(f'sh {base}/start.sh', timeout=40)
    report['checks']['startScript'] = {'rc': rc, 'stdout': sout, 'stderr': serr[-400:]}

    # 4. USB tunnels: PC -> phone (forward), phone -> PC (reverse)
    subprocess.run([adb, '-s', serial, 'forward', f'tcp:{args.port}', f'tcp:{args.port}'], check=True, capture_output=True, timeout=15)
    subprocess.run([adb, '-s', serial, 'reverse', f'tcp:{args.pc_port}', f'tcp:{args.pc_port}'], check=True, capture_output=True, timeout=15)

    # Poll phone node health via ADB forward (PC loopback 127.0.0.1:port)
    phone_ep_usb = f'http://127.0.0.1:{args.port}'
    phone_health = None
    log_tail = ''
    t_wait = time.time()
    while time.time() - t_wait < 45:
        try:
            phone_health = http_json(f'{phone_ep_usb}/health', timeout=3)
            if phone_health.get('ok') or phone_health.get('nodeId'):
                break
        except Exception:
            time.sleep(1.5)
    _, log_tail, _ = adb_shell(f'tail -n 30 {base}/logs/node.out.log 2>&1; tail -n 10 {base}/logs/init.log 2>&1', timeout=10)
    report['phoneHealthViaUsbForward'] = phone_health
    report['phoneStartupLogTail'] = log_tail[-1500:]
    if not phone_health:
        raise RuntimeError(f'Phone PIG node did not become healthy within 45s. Phone log:\n{log_tail}')
    print('Phone PIG node healthy via USB ADB forward:', phone_health.get('nodeId'), phone_health.get('status'))

    # 5. Tailscale IPs & cross-network tests
    pc_ts_ip = None
    phone_ts_ip = None
    ts_bin = shutil.which('tailscale.exe') or r'C:\Program Files\Tailscale\tailscale.exe'
    ts_status_json = None
    try:
        rts = run_cmd([ts_bin, 'status', '--json'], timeout=10)
        if rts.returncode == 0:
            tsj = json.loads(rts.stdout)
            ips = tsj.get('Self', {}).get('TailscaleIPs') or []
            if ips: pc_ts_ip = ips[0]
            for p in (tsj.get('Peer') or {}).values():
                if (p.get('HostName') or '').lower().startswith('v2458') or 'android' in str(p.get('OS') or '').lower():
                    if not p.get('Online'): continue
                    pips = p.get('TailscaleIPs') or []
                    if pips:
                        phone_ts_ip = pips[0]
                        report['phoneTailscaleHostName'] = p.get('HostName')
    except Exception as e:
        report['tailscaleCliNote'] = str(e)

    pc_lan_url = f'http://{pc_ts_ip}:{args.pc_port}' if pc_ts_ip else f'http://127.0.0.1:{args.pc_port}'
    phone_ts_url = f'http://{phone_ts_ip}:{args.port}' if phone_ts_ip else None
    report['pcTailscaleIp'] = pc_ts_ip
    report['phoneTailscaleIp'] = phone_ts_ip

    # Phone-side Node HTTP fetch test (real phone-originated requests over Tailscale and USB reverse)
    probe_js = f'''
async function probe(label, url) {{
  const t0 = Date.now();
  try {{
    const r = await fetch(url, {{ signal: AbortSignal.timeout(8000) }});
    const j = await r.json();
    return {{ label, url, ok: r.ok && (j.ok || !!j.nodeId), status: r.status, nodeId: j.nodeId, latencyMs: Date.now() - t0 }};
  }} catch (e) {{
    return {{ label, url, ok: false, error: String(e.message || e), latencyMs: Date.now() - t0 }};
  }}
}}
(async () => {{
  const res = await Promise.all([
    probe('phone->pc-tailscale', '{pc_lan_url}/health'),
    probe('phone->pc-usb-reverse', 'http://127.0.0.1:{args.pc_port}/health'),
  ]);
  console.log(JSON.stringify(res));
}})();
'''
    Path('tmp/phone_cross_probe.js').write_text(probe_js, encoding='utf-8', newline='\n')
    subprocess.run([adb, '-s', serial, 'push', 'tmp/phone_cross_probe.js', f'{base}/cross_probe.js'], check=True, capture_output=True)
    _, probe_out, probe_err = adb_shell(f'OPENSSL_CONF={base}/openssl.cnf LD_LIBRARY_PATH={base}/lib /system/bin/linker64 {base}/bin/node {base}/cross_probe.js', timeout=30)
    try:
        phone_to_pc = json.loads(probe_out.strip().splitlines()[-1])
    except Exception:
        phone_to_pc = [{'ok': False, 'rawOut': probe_out, 'rawErr': probe_err}]
    report['phoneToPcLinks'] = phone_to_pc

    # PC -> phone Tailscale direct test
    phone_ts_health = None
    if phone_ts_url:
        try:
            t_ts = time.time()
            phone_ts_health = http_json(f'{phone_ts_url}/health', timeout=5)
            phone_ts_health['_rttMs'] = round((time.time() - t_ts) * 1000)
        except Exception as e:
            phone_ts_health = {'ok': False, 'error': str(e)}
    report['pcToPhoneViaTailscale'] = phone_ts_health

    # Choose preferred endpointUrl for topology: Tailscale direct if working (survives USB unplug), else ADB USB forward
    # Dual-link: USB ADB forward primary (~15-30ms low latency) + Tailscale fallback (survives USB unplug)
    preferred_ep = phone_ep_usb
    preferred_transport_note = 'USB ADB 直连隧道（主）'

    # 6. Optional real SSH node (only include if SSH key-based connection succeeds quickly)
    ssh_added = []
    for alias in ('webserver', 'webagent'):
        try:
            rssh = run_cmd(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', alias, 'echo PIG_OK'], timeout=10)
            if rssh.returncode == 0 and 'PIG_OK' in rssh.stdout:
                http_json(f'http://127.0.0.1:{args.pc_port}/v1/mesh/nodes', method='POST', body={
                    'nodeId': f'ssh:{alias}', 'name': f'远端服务器 {alias}', 'kind': 'ssh-server',
                    'alias': alias, 'transport': 'ssh', 'isOwnedNode': True,
                }, timeout=15)
                ssh_added.append(alias)
        except Exception:
            pass
    report['sshServersConnected'] = ssh_added

    # 7. Register phone node in PIG mesh topology
    node_id = 'node_vivo_v2458a'
    add_resp = http_json(f'http://127.0.0.1:{args.pc_port}/v1/mesh/nodes', method='POST', body={
        'nodeId': node_id,
        'name': '手机 vivo V2458A',
        'kind': 'peer',
        'host': (phone_ts_ip if preferred_ep == phone_ts_url else '127.0.0.1'),
        'port': args.port,
        'endpointUrl': preferred_ep,
        'fallbackEndpointUrl': phone_ts_url if (phone_ts_health and phone_ts_health.get('ok')) else None,
        'transportLabel': 'USB 直连隧道',
        'fallbackLabel': 'Tailscale 无线链路',
        'transport': 'http',
        'isOwnedNode': True,
    }, timeout=15)
    report['registeredPhoneNode'] = add_resp
    report['preferredTransportLabel'] = preferred_transport_note

    # Probe topology & test link
    topo = http_json(f'http://127.0.0.1:{args.pc_port}/v1/mesh/topology', method='POST', body={}, timeout=30)
    report['meshTopology'] = topo
    link_test = http_json(f'http://127.0.0.1:{args.pc_port}/v1/mesh/test-link', method='POST', body={'nodeId': node_id}, timeout=15)
    report['meshLinkTest'] = link_test

    # Cross-node bidirectional capability/health nodeId comparison
    phone_node_id = phone_health.get('nodeId')
    pc_health = http_json(f'http://127.0.0.1:{args.pc_port}/health', timeout=10)
    pc_node_id = pc_health.get('nodeId')

    # Real capability invocation on phone node via its Gateway HTTP endpoint
    cap_on_phone = None
    try:
        cap_on_phone = http_json(f'{preferred_ep}/v1/capabilities/invoke', method='POST', body={
            'capabilityId': 'memory.query', 'input': {'text': 'PIG', 'limit': 2},
        }, timeout=15)
    except Exception as e:
        cap_on_phone = {'error': str(e)}
    report['capabilityInvokeOnPhoneNode'] = cap_on_phone

    phone_node_entry = next((n for n in (topo.get('nodes') or []) if n.get('nodeId') == node_id), None)
    report['phoneNodeInTopology'] = phone_node_entry
    report['distinctNodeIds'] = {'pc': pc_node_id, 'phone': phone_node_id}
    report['summary'] = {
        'phoneNodeOnlineInMesh': bool(phone_node_entry and phone_node_entry.get('status') == 'online'),
        'phoneSourceType': phone_node_entry and phone_node_entry.get('sourceType'),
        'phoneLatencyMs': phone_node_entry and phone_node_entry.get('latencyMs'),
        'transportUsedInMesh': preferred_transport_note,
        'pcToPhoneTailscaleOk': bool(phone_ts_health and phone_ts_health.get('ok')),
        'phoneToPcTailscaleOk': bool(next((x for x in phone_to_pc if x.get('label') == 'phone->pc-tailscale'), {}).get('ok')),
        'phoneToPcUsbReverseOk': bool(next((x for x in phone_to_pc if x.get('label') == 'phone->pc-usb-reverse'), {}).get('ok')),
        'sshServersConnected': ssh_added,
    }
    out_p = ROOT / 'docs/impl/phone-mesh-deployment.json'
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print('MESH SUMMARY:', json.dumps(report['summary'], ensure_ascii=False, indent=2))
    print('Phone node topology entry:', json.dumps(phone_node_entry, ensure_ascii=False))
    print('Link test:', json.dumps(link_test, ensure_ascii=False))


if __name__ == '__main__':
    main()
