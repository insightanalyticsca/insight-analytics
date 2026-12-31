import hashlib, json, os, shlex, subprocess, time, urllib.request, urllib.error

DOMAIN = "insight-analytics.ca"
WORKER = "insight-analytics"
ACCOUNT = os.environ["CF_ACCOUNT"]
TOKEN = os.environ["CF_TOKEN"]
API = "https://api.cloudflare.com/client/v4"
NS = {"keanu.ns.cloudflare.com", "noor.ns.cloudflare.com"}
OLD_A = {"185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153"}
OLD_WWW = "insightanalyticsca.github.io"
TXT = {
    DOMAIN: {"a8f2b45b07b285814590a7d0c7de35e259572ea9af312b6e6f815f9edc638e34", "814d7aae8cc17495b4405a1c3f258c0190c461c104ccabf2fa81ef73311aac6f"},
    "dc-8e814c8572._spfm."+DOMAIN: {"5a63e1ea1ec51f641528f3e9cadf5f0aa2151da5d565a89a4aaf7bd1021aa805"},
    "encode._domainkey."+DOMAIN: {"df787e95a2ac370486c190cac6524c1459e187e522e66f7f444688c921e8b40d"},
    "_github-pages-challenge-dream-framework."+DOMAIN: {"5b948152c3d8ef3ad37f5133dca58ff74baeb08dace34795f4becfc4981d6858"}
}

def cf(path, method="GET", payload=None):
    req = urllib.request.Request(API+path, data=json.dumps(payload).encode() if payload is not None else None, method=method, headers={"Authorization":"Bearer "+TOKEN,"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(req, timeout=45) as response:
            result=json.load(response)
    except urllib.error.HTTPError as exc:
        result=json.loads(exc.read())
    if not result.get("success"):
        raise RuntimeError(f"Cloudflare {method} {path.split('?')[0]} failed: {result.get('errors')}")
    return result["result"]

def dig(name, kind):
    return subprocess.check_output(["dig","+short","+time=5","+tries=1",name,kind],text=True,timeout=15).strip().splitlines()

def normalize_txt(value):
    value=value.strip()
    return "".join(shlex.split(value)) if value.startswith('"') else value

def records(zone):
    return cf("/zones/"+zone+"/dns_records?per_page=100")

def verify_mail_and_txt(rr):
    mx={(int(r["priority"]),r["content"].rstrip(".")) for r in rr if r["type"]=="MX" and r["name"]==DOMAIN}
    if mx != {(10,"mx.zoho.com"),(20,"mx2.zoho.com"),(50,"mx3.zoho.com")}:
        raise RuntimeError("MX differs from exported DNS; no routing changes.")
    for host,target in [("mail."+DOMAIN,"domain.mail.yandex.net"),("_domainconnect."+DOMAIN,"_domainconnect.gd.domaincontrol.com")]:
        match=[r for r in rr if r["name"]==host and r["type"]=="CNAME"]
        if len(match)!=1 or match[0]["content"].rstrip(".")!=target or match[0].get("proxied"):
            raise RuntimeError("Missing or proxied DNS-only alias: "+host)
    for name, expected in TXT.items():
        actual={hashlib.sha256(normalize_txt(r["content"]).encode()).hexdigest() for r in rr if r["type"]=="TXT" and r["name"]==name}
        if not expected.issubset(actual): raise RuntimeError("TXT mismatch: "+name)
    print("PASS: preserved both DNS-only aliases, all three Zoho MX and five exported TXT records",flush=True)

def binding(host):
    result=cf("/accounts/"+ACCOUNT+"/workers/domains?hostname="+host)
    result=[r for r in result if r.get("hostname")==host]
    if result and (len(result)!=1 or result[0].get("service")!=WORKER):
        raise RuntimeError("Unexpected existing Worker binding for "+host)
    return bool(result)

def attach(host,zone):
    cf("/accounts/"+ACCOUNT+"/workers/domains","PUT",{"hostname":host,"service":WORKER,"zone_id":zone,"environment":"production"})
    if not binding(host): raise RuntimeError("Worker binding not verified for "+host)
    print("PASS: Worker domain attached: "+host,flush=True)

def live(host,seconds=150):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        try:
            origin="https://"+host
            req=urllib.request.Request(origin+"/api/groq-proxy",method="OPTIONS",headers={"Origin":origin,"User-Agent":"InsightAnalytics-Deployment-Verification/1.0"})
            with urllib.request.urlopen(req,timeout=10) as res:
                print("Gateway check:",host,res.status,"Allow:",res.headers.get("Allow",""),flush=True)
                if res.status==204 and "POST" in res.headers.get("Allow",""):
                    with urllib.request.urlopen(urllib.request.Request(origin+"/",headers={"User-Agent":"InsightAnalytics-Deployment-Verification/1.0"}),timeout=10) as home:
                        if home.status==200 and b"Insight Analytics" in home.read(500000):
                            print("PASS: HTTPS home and Worker gateway on "+host,flush=True);return
        except Exception as exc:
            print("HTTPS readiness:",host,type(exc).__name__,str(exc),flush=True)
        time.sleep(10)
    raise RuntimeError("HTTPS/gateway not yet verified for "+host+"; leave GitHub public and wait for propagation.")

def verify_public_dns():
    mx={(int(x.split()[0]),x.split()[1].rstrip(".")) for x in dig(DOMAIN,"MX")}
    if mx != {(10,"mx.zoho.com"),(20,"mx2.zoho.com"),(50,"mx3.zoho.com")}:
        raise RuntimeError("Public MX differs from exported DNS; no routing changes.")
    for host,target in [("mail."+DOMAIN,"domain.mail.yandex.net"),("_domainconnect."+DOMAIN,"_domainconnect.gd.domaincontrol.com")]:
        if {x.rstrip(".") for x in dig(host,"CNAME")} != {target}:
            raise RuntimeError("Public DNS alias mismatch: "+host)
    for name,expected in TXT.items():
        actual={hashlib.sha256(normalize_txt(x).encode()).hexdigest() for x in dig(name,"TXT")}
        if not expected.issubset(actual):
            raise RuntimeError("Public TXT mismatch: "+name)
    print("PASS: public DNS confirms both aliases, all three MX records and five exported TXT records",flush=True)

def public_fallback(zone):
    verify_public_dns()
    if not binding(DOMAIN):
        a=set(dig(DOMAIN,"A"))
        aaaa=dig(DOMAIN,"AAAA")
        cname=dig(DOMAIN,"CNAME")
        print("Public apex records: A=", sorted(a), "AAAA=", aaaa, "CNAME=", cname,flush=True)
        if (a and a!=OLD_A) or aaaa or cname:
            raise RuntimeError("Apex has unexpected DNS records and is not bound; no routing changes.")
        attach(DOMAIN,zone)
    else:
        print("PASS: existing apex Worker binding verified",flush=True)
    host="www."+DOMAIN
    if not binding(host):
        www_cname=dig(host,"CNAME")
        www_a=dig(host,"A")
        www_aaaa=dig(host,"AAAA")
        print("Public www records: CNAME=",www_cname,"A=",www_a,"AAAA=",www_aaaa,flush=True)
        if www_cname or www_a or www_aaaa:
            live(DOMAIN)
            raise RuntimeError("Apex verified; www has existing DNS records. No records were deleted. Resolve the www record conflict in Cloudflare.")
        attach(host,zone)
    else:
        print("PASS: existing www Worker binding verified",flush=True)
    live(DOMAIN)
    live(host)
    verify_public_dns()
    print("PASS: both Worker custom domains verified and public mail DNS preserved.",flush=True)

# Wait for active delegation, then validate the exact account and authoritative zone.
for attempt in range(12):
    zones=cf("/zones?name="+DOMAIN+"&account.id="+ACCOUNT)
    if len(zones)!=1: raise RuntimeError("Zone not accessible using existing Cloudflare credentials; add zone permissions.")
    z=zones[0]
    print("Zone status:",z.get("status"),flush=True)
    if set(x.rstrip(".") for x in z.get("name_servers",[]))!=NS:
        raise RuntimeError("Zone has unexpected assigned nameservers.")
    if z.get("status")=="active" and set(x.rstrip(".") for x in dig(DOMAIN,"NS"))==NS: break
    time.sleep(10)
else: raise RuntimeError("Zone activation or DNS propagation is pending; no routing changes made.")
zone=z["id"]
try:
    rr=records(zone)
except RuntimeError as exc:
    if "Authentication error" not in str(exc) or "10000" not in str(exc):
        raise
    print("DNS API is not authorized; using public DNS verification and Worker API only. No DNS deletion permitted.",flush=True)
    public_fallback(zone)
    raise SystemExit(0)
verify_mail_and_txt(rr)
# Work on the apex first, without deleting existing DNS by hand.
if not binding(DOMAIN):
    current=[r for r in rr if r["name"]==DOMAIN and r["type"] in ("A","AAAA","CNAME")]
    if current and ({r["content"] for r in current}!=OLD_A or any(r["type"]!="A" or r.get("proxied") for r in current)):
        raise RuntimeError("Unexpected apex records; stopping rather than overriding.")
    attach(DOMAIN,zone)
live(DOMAIN)
# www CNAME conflicts with Worker Custom Domains according to Cloudflare docs.
# Only replace the exact old DNS-only GitHub CNAME after the apex is verified.
host="www."+DOMAIN
if not binding(host):
    current=[r for r in records(zone) if r["name"]==host and r["type"] in ("A","AAAA","CNAME")]
    if current and (len(current)!=1 or current[0]["type"]!="CNAME" or current[0]["content"].rstrip(".")!=OLD_WWW or current[0].get("proxied")):
        raise RuntimeError("Unexpected www DNS; no changes made.")
    old=current[0] if current else None
    if old:
        cf("/zones/"+zone+"/dns_records/"+old["id"],"DELETE")
    try:
        attach(host,zone)
    except Exception:
        if old and not binding(host):
            cf("/zones/"+zone+"/dns_records","POST",{k:old[k] for k in ["name","type","content","ttl","proxied"]})
            print("Restored original www GitHub CNAME.",flush=True)
        raise
live(host)
verify_mail_and_txt(records(zone))
print("PASS: apex and www served by Cloudflare Worker, email and verification records preserved.",flush=True)
