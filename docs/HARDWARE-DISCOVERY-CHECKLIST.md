# Hardware and network discovery checklist

Project: Xcel Tech Neighbourhood Internet (operated by Excel Palace Global Concept)
For: Quadri, or whoever runs P2-DEV-09 with his approval
Prepared in P2-DEV-01, Thursday 26 November 2026 (WAT). **Nothing has been run on the Dell yet.**

## Ground rules

- **Read-only.** Every step below only reads information. Do not install, update, partition, format, reboot, adopt or migrate anything. Do not change VLANs, firewall rules, SSIDs or WAN settings. In web UIs, look and take screenshots, but do not press Save or Apply.
- **Do not install `smartmontools` or anything else on the Dell.** If `smartctl` is missing, record "not installed" and stop there.
- Before sharing any output, remove passwords, keys, Wi-Fi passphrases, public IPs you consider private, and serial numbers. Never paste credentials into the capture table.
- If a value is unknown, write "unknown". Do not guess.

## A. Commands from the share (run on the Dell's existing Debian terminal)

These are the exact commands in the share (Proxmox plan, section 7, "Important checks before we install"):

```bash
# Identify physical disks and their capacities
lsblk -o NAME,SIZE,MODEL,ROTA,TYPE,FSTYPE,MOUNTPOINTS

# Identify Debian version
cat /etc/os-release

# Identify memory and processor
free -h
lscpu

# Identify current network configuration
ip -br addr
ip route

# Check disk health utility availability
which smartctl
```

In the `lsblk` output, `ROTA = 1` is a spinning HDD and `ROTA = 0` is an SSD. The share also asks: **is the Omada Controller installed on this Dell, on another computer, or not installed yet?**

## B. Additional read-only checks (proposed in P2-DEV-01, not in the share)

These checks cover the remaining facts the share and plan list as unknown. They only read information. Skip any you are not comfortable running.

```bash
# Disk health, ONLY if `which smartctl` printed a path (replace sdX / nvme0n1 with names from lsblk)
sudo smartctl -H /dev/sdX
sudo smartctl -i /dev/sdX            # model, capacity, interface

# Is an Omada Controller (or its MongoDB) present on this machine?
dpkg -l | grep -i -E 'omada|tpeap|mongo'
systemctl list-units --type=service --all | grep -i -E 'omada|tpeap|mongo'

# What is listening on this host (look for Controller / database / other services, e.g. CultivaNode)
sudo ss -ltnp

# Virtualisation support (needed before Proxmox; BIOS setting is checked separately)
grep -c -E 'vmx|svm' /proc/cpuinfo

# Free space on current filesystems (what would need backing up)
df -h

# Running containers / VMs, if any (prints an error if not installed; that is fine)
docker ps 2>/dev/null; virsh list --all 2>/dev/null
```

## C. Read from web UIs (look only, do not change anything)

| Where | What to record |
|---|---|
| Omada Controller UI (wherever it runs) | Controller version; Settings → Controller backup status; list of adopted devices with model, hardware revision and firmware |
| ER605 V2 (via Controller or its own UI) | Firmware version; WAN1 / WAN2 configuration (which port is Airtel, which is Starlink, load-balance or failover mode); existing LAN networks / VLAN IDs and subnets; DHCP ranges; existing firewall / ACL rules |
| TL-SG2210P | Hardware revision (label on the device); firmware; existing 802.1Q VLANs and port memberships; **PoE budget** and current PoE draw |
| EAP110 Outdoor | Hardware revision (label); firmware; current SSIDs and their VLANs; whether a portal is already configured |
| Dell BIOS (only at a planned reboot, not for this checklist) | Intel Virtualization Technology enabled? SATA mode (AHCI?), boot mode (UEFI/Legacy) |
| Airtel ZTE G5FA / MF296A, Starlink | Whether each is in bridge or router mode; Starlink subscription status |

## D. Capture table (blank, for Quadri / P2-DEV-09)

| # | Item | Value | Source (command / UI) | Captured by / date (WAT) |
|---|---|---|---|---|
| 1 | Disk 1: name, model, size, ROTA (SSD/HDD), interface (SATA / NVMe) | | `lsblk`, `smartctl -i` | |
| 2 | Disk 2: name, model, size, ROTA, interface | | `lsblk`, `smartctl -i` | |
| 3 | Disk health (each disk) | | `smartctl -H` or "smartctl not installed" | |
| 4 | Current partitions / mount points and used space | | `lsblk`, `df -h` | |
| 5 | Important data on the Dell that needs backup before any install | | Quadri | |
| 6 | Debian version (`PRETTY_NAME`, `VERSION_ID`) | | `/etc/os-release` | |
| 7 | RAM total / available | | `free -h` | |
| 8 | CPU model, cores / threads, VT-x flag present | | `lscpu`, `/proc/cpuinfo` | |
| 9 | Network interfaces and current IPs on the Dell | | `ip -br addr` | |
| 10 | Default gateway and routes | | `ip route` | |
| 11 | Intended static management IP for the Dell / Proxmox | | Quadri | |
| 12 | Omada Controller present? (this Dell / another computer / OC hardware / none) | | `dpkg`, `systemctl`, Quadri | |
| 13 | Omada Controller version and where its backups are | | Controller UI | |
| 14 | ER605 V2 firmware version | | Controller / ER605 UI | |
| 15 | TL-SG2210P hardware revision, firmware, PoE budget and draw | | Device label, UI | |
| 16 | EAP110 Outdoor hardware revision and firmware | | Device label, Controller UI | |
| 17 | Existing VLAN IDs, subnets and port memberships | | ER605 / switch UI | |
| 18 | Existing SSIDs and their VLANs / portal settings | | Controller UI | |
| 19 | WAN setup: Airtel port/mode, Starlink port/mode and subscription status, failover vs load-balance | | ER605 UI, Quadri | |
| 20 | Other services already on the Dell (listening ports, containers, VMs), incl. anything CultivaNode-related | | `ss -ltnp`, `docker ps`, `virsh list` | |
| 21 | Where CultivaNode runs on the network (host / subnet) | | Quadri | |
| 22 | BIOS: VT enabled, SATA mode, boot mode | | BIOS (planned reboot only) | |
| 23 | Who may physically access the Dell, switch and APs | | Quadri | |
| 24 | Notes / anything unexpected | | | |
