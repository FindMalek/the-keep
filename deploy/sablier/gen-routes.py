# Generates deploy/traefik/sleep-on-idle.yml (→ /etc/dokploy/traefik/dynamic/sleep-on-idle.yml on the-keep).
# Usage: python3 gen-routes.py "" 30m > ../traefik/sleep-on-idle.yml   (first arg: comma list of names to limit to)
# Edit DEMOS to add or remove a demo, then copy the file to the box (Traefik picks it up live).
import sys
# service, host label, port, extra middlewares before sleep
DEMOS = [
    ("demo-existence-uykb6k", "existence", 3000, []),
    ("demo-function03-htet8w", "function03", 3000, []),
    ("demo-hooks-fyi-6nvtog", "hooks-fyi", 3000, []),
    ("demo-lead-insight-ixnpmu", "lead-insight", 3000, []),
    ("demo-primavera-fxulgc", "primavera", 3000, []),
    ("demo-promolab-hbyre0", "promolab", 3000, []),
    ("demo-rfh-ue7yvr", "rfh", 3000, ["redirect-demo-rfh-ue7yvr-5"]),
    ("demo-stage-up-3ocli3", "stage-up", 3000, []),
    ("demo-tallyzero-xezon8", "tallyzero", 3000, []),
    ("demo-undrstnd-api-ladsqr", "undrstnd-api", 8000, []),
    ("demo-undrstnd-docs-1sqikt", "undrstnd-docs", 3001, []),
    ("demo-undrstnd-zcpu6x", "undrstnd", 3000, []),
    ("demo-uniswaphooks-6jmi4a", "uniswaphooks", 3000, []),
]
only = set(sys.argv[1].split(",")) if len(sys.argv) > 1 and sys.argv[1] else None
session = sys.argv[2] if len(sys.argv) > 2 else "30m"
out = ["""# Lives at /etc/dokploy/traefik/dynamic/sleep-on-idle.yml on the-keep. Hand-written, Dokploy never touches it.
# Sleep-on-idle for demos (Sablier, deploy/sablier/docker-compose.yml). Each demo gets a websecure router with
# priority 1000 that shadows Dokploy's own router for the same host and adds the sablier middleware.
# Dokploy's routers stay as they are, so deleting this file (or a block in it) puts a demo straight back on its
# normal route. The plugin itself is declared in /etc/dokploy/traefik/traefik.yml (experimental.plugins.sablier).
# Redeploying a demo in Dokploy leaves this file alone; the demo comes up, gets a 30m session, then sleeps.
# To opt a demo out remove its router+middleware+service here
# and drop its sablier.enable label (Dokploy swarm settings + docker service update --label-rm sablier.enable).
# keep-reachability skips every host that has a sleep-* router, so its checks never wake or redeploy a demo.
http:
  routers:"""]
for svc, name, port, mws in DEMOS:
    if only and name not in only: continue
    out.append(f"""    sleep-{name}:
      rule: Host(`{name}.demo.findmalek.engineer`)
      entryPoints: [websecure]
      priority: 1000
      middlewares: [{", ".join(mws + ["sleep-" + name, "sleep-retry"])}]
      service: sleep-{name}
      tls:
        certResolver: cloudflare""")
out.append("""  middlewares:
    # sablier calls a demo ready once its swarm task runs; the app may need a few more seconds to listen
    sleep-retry:
      retry:
        attempts: 20
        initialInterval: 500ms""")
for svc, name, port, mws in DEMOS:
    if only and name not in only: continue
    out.append(f"""    sleep-{name}:
      plugin:
        sablier:
          sablierUrl: http://keep-sablier:10000
          names: {svc}
          sessionDuration: {session}
          failOpen: true
          dialTimeout: 2s
          dynamic:
            displayName: {name} demo
            refreshFrequency: 3s
          blocking:
            timeout: 60s""")
out.append("  services:")
for svc, name, port, mws in DEMOS:
    if only and name not in only: continue
    out.append(f"""    sleep-{name}:
      loadBalancer:
        servers:
          - url: http://{svc}:{port}
        passHostHeader: true""")
print("\n".join(out))
