import { isValidObjectId } from "mongoose";
import { BlogPost } from "../models/index.js";
import { AppError, mapDoc } from "../lib/errors.js";

export type BlogInput = {
  slug?: string;
  store?: string;
  title?: string;
  metaTitle?: string;
  description?: string;
  excerpt?: string;
  topic?: string;
  coverImage?: string;
  author?: string;
  body?: string;
  faqs?: { question: string; answer: string }[];
  published?: boolean;
  publishedAt?: string | Date | null;
};

const LIST_FIELDS = { body: 0, faqs: 0 } as const;

export function slugify(s: string) {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
}

/** Published posts for a storefront, newest first (no body). */
export async function listPublished(store: string, query: { page?: number; limit?: number }) {
  const page = Math.max(1, query.page ?? 1);
  const limit = Math.min(100, Math.max(1, query.limit ?? 24));
  const filter = { store, published: true, publishedAt: { $lte: new Date() } };
  const [docs, total] = await Promise.all([
    BlogPost.find(filter, LIST_FIELDS).sort({ publishedAt: -1 }).skip((page - 1) * limit).limit(limit),
    BlogPost.countDocuments(filter),
  ]);
  return { items: docs.map((d) => mapDoc(d)), total, page, limit, totalPages: Math.ceil(total / limit) };
}

export async function getPublishedBySlug(store: string, slug: string) {
  const doc = await BlogPost.findOne({ store, slug, published: true, publishedAt: { $lte: new Date() } });
  if (!doc) throw new AppError(404, "Post not found");
  return mapDoc(doc);
}

/** Admin list: every post of a store (or all stores), newest first. */
export async function listAll(store?: string) {
  const docs = await BlogPost.find(store ? { store } : {}, LIST_FIELDS).sort({ createdAt: -1 });
  return docs.map((d) => mapDoc(d));
}

export async function getById(id: string) {
  if (!isValidObjectId(id)) throw new AppError(404, "Post not found");
  const doc = await BlogPost.findById(id);
  if (!doc) throw new AppError(404, "Post not found");
  return mapDoc(doc);
}

function normalize(data: BlogInput, existing?: { published?: boolean; publishedAt?: Date | null }) {
  const out: Record<string, unknown> = { ...data };
  if (typeof data.slug === "string") out.slug = slugify(data.slug);
  // Publishing for the first time stamps the date unless one was given.
  if (data.published && !data.publishedAt && !existing?.publishedAt) out.publishedAt = new Date();
  if (data.publishedAt === null) delete out.publishedAt;
  return out;
}

export async function createPost(data: BlogInput) {
  const slug = slugify(data.slug || data.title || "");
  if (!slug) throw new AppError(400, "Slug or title is required");
  const store = data.store || "serverembassy";
  if (await BlogPost.exists({ store, slug })) throw new AppError(409, "A post with this slug already exists");
  const doc = await BlogPost.create(normalize({ ...data, slug, store }));
  return mapDoc(doc);
}

export async function updatePost(id: string, data: BlogInput) {
  if (!isValidObjectId(id)) throw new AppError(404, "Post not found");
  const existing = await BlogPost.findById(id);
  if (!existing) throw new AppError(404, "Post not found");
  const update = normalize(data, existing);
  if (update.slug && update.slug !== existing.slug) {
    if (await BlogPost.exists({ store: existing.store, slug: update.slug, _id: { $ne: existing._id } })) {
      throw new AppError(409, "A post with this slug already exists");
    }
  }
  const doc = await BlogPost.findByIdAndUpdate(id, update, { new: true });
  return mapDoc(doc!);
}

export async function deletePost(id: string) {
  if (!isValidObjectId(id)) throw new AppError(404, "Post not found");
  const res = await BlogPost.findByIdAndDelete(id);
  if (!res) throw new AppError(404, "Post not found");
}

/** Slugs + dates for the storefront's sitemap-blog.xml. */
export async function listSitemap(store: string) {
  const docs = await BlogPost.find(
    { store, published: true, publishedAt: { $lte: new Date() } },
    { slug: 1, updatedAt: 1, _id: 0 },
  )
    .sort({ publishedAt: -1 })
    .lean();
  return docs.map((d) => ({ slug: d.slug, updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null }));
}
