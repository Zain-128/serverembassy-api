import { isValidObjectId } from "mongoose";
import { Category, PageSeo } from "../models/index.js";
import { AppError, mapDoc } from "../lib/errors.js";

const STORE = "serverembassy";

/**
 * Storefront pages whose meta title and description staff can change. `title`
 * and `description` are the built-in texts (they live in the storefront's code)
 * and are only shown in the admin as "what Google sees until you type your own".
 */
const PAGES = [
  { path: "/", label: "Home", title: "Server Embassy | Trusted Enterprise IT Hardware & Global Solutions", description: "Buy enterprise servers, storage, networking and parts from Dell, Cisco, HPE, Lenovo and Intel. Fully tested, 30-day replacement, fast FedEx shipping." },
  { path: "/shop", label: "Shop (all products)", title: "Warehouse — Enterprise IT Hardware", description: "Browse enterprise IT hardware by SKU, brand, and category — servers, storage, networking, and components. New, used & certified refurbished." },
  { path: "/configurator", label: "Server Configurator", title: "Custom Server Configurator | Dell, HPE & Cisco Rack Architecture", description: "Design and configure custom enterprise rack servers. Select Dell PowerEdge, HPE ProLiant, or Cisco UCS chassis, Intel Xeon/AMD EPYC CPUs, ECC RAM, NVMe/SAS storage arrays, and request instant B2B quotes." },
  { path: "/b2b-procurement", label: "B2B Procurement", title: "B2B Procurement & Bulk Orders", description: "Bulk pricing, purchase orders and tax-exempt buying for businesses, schools and government. Send your parts list to Server Embassy and get a quote." },
  { path: "/blog", label: "Blog (main page)", title: "Blog & Buying Guides", description: "Buying guides and how-tos for enterprise IT hardware: servers, storage, memory, RAID, networking and power, from the Server Embassy team." },
  { path: "/about", label: "About Us", title: "About Server Embassy | Trusted Enterprise IT Hardware & Global Solutions", description: "Server Embassy delivers enterprise IT hardware with global reach, custom configurations and trusted brands including Dell, Cisco, HPE and Lenovo." },
  { path: "/contact", label: "Contact Us", title: "Contact Us", description: "Get in touch with Server Embassy for enterprise IT hardware quotes, custom server configurations, bulk orders, and technical inquiries." },
  { path: "/faq", label: "FAQ", title: "Frequently Asked Questions", description: "Common questions and answers regarding orders, shipping, payment methods, warranty, and returns at Server Embassy." },
  { path: "/rma", label: "RMA / Returns Request", title: "RMA Request | Returns & Warranty Claims", description: "Request a Return Merchandise Authorization (RMA) for a return, advance replacement, repair or refund on enterprise IT hardware purchased from Server Embassy." },
  { path: "/policies/return-policy", label: "Return Policy", title: "Return Policy", description: "Return windows, requirements and the steps to return or replace an item." },
  { path: "/policies/shipping-policy", label: "Shipping Policy", title: "Shipping Policy", description: "How we pack, ship and track IT hardware orders in the US and worldwide." },
  { path: "/policies/warranty", label: "Warranty Information", title: "Warranty Information", description: "What coverage you get, what it excludes, and how to make a claim." },
  { path: "/policies/payment-methods", label: "Payment Methods", title: "Payment Methods", description: "The secure ways to pay Server Embassy, for single parts or large orders." },
  { path: "/policies/tax-exempt", label: "Tax-Exempt Purchases", title: "Tax-Exempt Purchases", description: "How qualifying organizations buy from Server Embassy without sales tax." },
  { path: "/policies/terms-and-conditions", label: "Terms & Conditions", title: "Terms & Conditions", description: "The terms that apply when you use serverembassy.com and buy from us." },
  { path: "/policies/privacy-policy", label: "Privacy Policy", title: "Privacy Policy", description: "What information we collect, why we collect it, and the control you have over it." },
];

export type SeoInput = { metaTitle: string; metaDescription: string };

/** Pages with staff-written texts, for the storefront: { "/about": { metaTitle, metaDescription } }. */
export async function getPageSeo() {
  const docs = await PageSeo.find({ store: STORE }).lean();
  return Object.fromEntries(docs.map((d) => [d.path, { metaTitle: d.metaTitle, metaDescription: d.metaDescription }]));
}

export async function listPages() {
  const saved = await getPageSeo();
  return PAGES.map(({ path, label, title, description }) => ({
    path,
    label,
    defaultTitle: title,
    defaultDescription: description,
    metaTitle: saved[path]?.metaTitle ?? "",
    metaDescription: saved[path]?.metaDescription ?? "",
  }));
}

/** Empty texts bring the built-in ones back. */
export async function updatePage(path: string, input: SeoInput) {
  if (!PAGES.some((p) => p.path === path)) throw new AppError(404, "Page not found");
  await PageSeo.updateOne({ store: STORE, path }, { $set: input }, { upsert: true });
  return { path, ...input };
}

/** Meta texts only: name, URL, parent and the rest of the category stay as they are. */
export async function updateCategorySeo(id: string, { metaTitle, metaDescription }: SeoInput) {
  if (!isValidObjectId(id)) throw new AppError(404, "Category not found");
  const doc = await Category.findOneAndUpdate({ _id: id, store: STORE }, { $set: { metaTitle, metaDescription } }, { new: true });
  if (!doc) throw new AppError(404, "Category not found");
  return mapDoc(doc);
}
