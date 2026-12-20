/**
 * Puts the 72 flat categories (one per feed product_type) under 10 parent groups,
 * so the shop and the admin can filter by group. Products and category slugs are not
 * touched, so every /shop/<slug> address keeps working; a parent page lists the
 * products of all its subcategories. Where a group name already exists as a category
 * (memory, processors, motherboards) that category becomes the parent.
 * Safe to run again.
 *
 *   node dist/scripts/group-categories.js [--dry-run]
 */
import "dotenv/config";
import { connectDb, disconnectDb } from "../lib/db.js";
import { storeKey } from "../lib/staff-store.js";
import { Category } from "../models/index.js";

const GROUPS: Array<{ slug: string; name: string; children: string[] }> = [
  {
    slug: "memory",
    name: "Memory",
    children: ["server-memory", "laptop-memory", "desktop-memory", "cache-memory", "flash-memory", "memory-classification"],
  },
  {
    slug: "storage",
    name: "Storage",
    children: [
      "solid-state-drives", "storage-devices", "laptop-hard-drive", "desktop-hard-drive",
      "external-hard-drive", "printer-hard-drive", "hard-drives", "server-hard-drive", "tape-drive",
      "ssd-hdd-accessories",
    ],
  },
  {
    slug: "storage-controllers",
    name: "Storage Controllers",
    children: [
      "sas-sata-controller", "scsi-controller", "fiber-channel-controller", "raid-controllers",
      "miscellaneous-controllers", "i-o-accelerator-cards",
    ],
  },
  {
    slug: "networking",
    name: "Networking",
    children: [
      "network-switches", "switch-modules", "routers", "router-chassis-modules", "wireless-router",
      "wireless-access-points", "wireless-lan-controllers", "wireless-lan-card", "network-adapters",
      "network-interface-cards", "transceiver", "network-accessories", "lan-wan-modules", "gateways",
      "network-bridges", "hubs", "antenna", "network-print-servers",
    ],
  },
  { slug: "network-security", name: "Network Security", children: ["firewalls", "security-appliances"] },
  {
    slug: "processors",
    name: "Processors",
    children: [
      "cpus-processors", "intel-unboxed-processors", "intel-retail-boxed-processors",
      "amd-retail-boxed-processors", "amd-unboxed-processors", "amd", "processor-boards",
    ],
  },
  {
    slug: "motherboards",
    name: "Motherboards",
    children: [
      "server-motherboards", "desktop-motherboards", "laptop-motherboards", "intel-motherboards",
      "amd-motherboards", "riser-cards",
    ],
  },
  {
    slug: "power",
    name: "Power",
    children: ["power-supplies", "power-distribution-unit-pdu", "ups", "power-adapter", "power-miscellaneous"],
  },
  {
    slug: "servers-racks",
    name: "Servers & Racks",
    children: ["server-systems", "server-racks-cabinets", "server-accessories", "kvm-switches", "laptop-docking-stations"],
  },
  {
    slug: "printers-scanners",
    name: "Printers & Scanners",
    children: ["barcode-scanners", "scanners", "label-printers", "receipt-printer", "barcode-printers"],
  },
];

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const store = storeKey(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "serverembassy");
  await connectDb();
  const all = await Category.find({ store }).select("slug name parentId").lean();
  const bySlug = new Map(all.map((c) => [c.slug as string, c]));
  const missing: string[] = [];
  let created = 0;
  let moved = 0;

  for (const [order, group] of GROUPS.entries()) {
    let parent = bySlug.get(group.slug);
    if (!parent) {
      created++;
      if (!dryRun) {
        const doc = await Category.create({ store, slug: group.slug, name: group.name, parentId: null, sortOrder: order });
        parent = doc.toObject();
      }
    } else if (!dryRun) {
      await Category.updateOne({ _id: parent._id }, { $set: { name: group.name, parentId: null, sortOrder: order } });
    }
    console.log(`${parent ? "" : "(new) "}${group.name} [${group.slug}]`);

    for (const slug of group.children) {
      const child = bySlug.get(slug);
      if (!child) {
        missing.push(slug);
        continue;
      }
      if (parent && String(child.parentId ?? "") === String(parent._id)) continue;
      moved++;
      if (!dryRun && parent) await Category.updateOne({ _id: child._id }, { $set: { parentId: parent._id } });
    }
  }

  const grouped = new Set(GROUPS.flatMap((g) => [g.slug, ...g.children]));
  const leftTopLevel = all.filter((c) => !grouped.has(c.slug as string)).map((c) => c.slug);
  console.log(dryRun ? "Dry run, nothing saved:" : "Done:", { created, moved, missing, leftTopLevel });
  await disconnectDb();
}

main().catch(async (e) => {
  console.error(e);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
