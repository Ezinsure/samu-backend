import type { StockTrackingMode } from "@prisma/client";
import type { StockAttributesSchema } from "./stock-attributes.js";

/** Default serialised device types seeded for internet + device stock. */
export type StockItemTypeSeed = {
  key: string;
  label: string;
  description: string;
  sortOrder: number;
  enabled: boolean;
  trackingMode?: StockTrackingMode;
  /** Optional per-unit attribute schema (brand/model, etc.). */
  attributesSchema?: StockAttributesSchema;
};

const SMARTPHONE_BRANDS = [
  { value: "Samsung", label: "Samsung" },
  { value: "Tecno", label: "Tecno" },
  { value: "Infinix", label: "Infinix" },
  { value: "Apple", label: "Apple" },
  { value: "Other", label: "Other" },
] as const;

/** Curated Samsung defaults for intake; Other + admin API extend the list. */
const SMARTPHONE_MODELS = [
  { value: "Galaxy A05", label: "Galaxy A05" },
  { value: "Galaxy A06", label: "Galaxy A06" },
  { value: "Galaxy A07", label: "Galaxy A07" },
  { value: "Galaxy A07s", label: "Galaxy A07s" },
  { value: "Galaxy A08", label: "Galaxy A08" },
  { value: "Galaxy A15", label: "Galaxy A15" },
  { value: "Galaxy A16", label: "Galaxy A16" },
  { value: "Galaxy A17", label: "Galaxy A17" },
  { value: "Galaxy A25", label: "Galaxy A25" },
  { value: "Galaxy A35", label: "Galaxy A35" },
  { value: "Galaxy A54", label: "Galaxy A54" },
  { value: "Galaxy S23 FE", label: "Galaxy S23 FE" },
  { value: "Other", label: "Other" },
] as const;

const SMARTPHONE_STORAGE = [
  { value: "32GB", label: "32GB" },
  { value: "64GB", label: "64GB" },
  { value: "128GB", label: "128GB" },
  { value: "256GB", label: "256GB" },
  { value: "Other", label: "Other" },
] as const;

const SMARTPHONE_RAM = [
  { value: "2GB", label: "2GB" },
  { value: "3GB", label: "3GB" },
  { value: "4GB", label: "4GB" },
  { value: "6GB", label: "6GB" },
  { value: "8GB", label: "8GB" },
  { value: "Other", label: "Other" },
] as const;

const SMARTPHONE_ATTRIBUTES: StockAttributesSchema = {
  fields: [
    {
      key: "brand",
      label: "Brand",
      type: "select",
      required: true,
      options: [...SMARTPHONE_BRANDS],
      placeholder: "Select brand",
    },
    {
      key: "model",
      label: "Model",
      type: "select",
      required: true,
      options: [...SMARTPHONE_MODELS],
      placeholder: "Select model",
    },
    {
      key: "storageGb",
      label: "Storage",
      type: "select",
      required: false,
      options: [...SMARTPHONE_STORAGE],
      placeholder: "Storage (optional)",
    },
    {
      key: "ramGb",
      label: "RAM",
      type: "select",
      required: false,
      options: [...SMARTPHONE_RAM],
      placeholder: "RAM (optional)",
    },
  ],
};

export const STOCK_ITEM_TYPE_CATALOG: StockItemTypeSeed[] = [
  {
    key: "sim_4g",
    label: "4G SIM",
    description:
      "Mobile / partner 4G SIM cards tracked by quantity until sold (serial captured at sale).",
    sortOrder: 10,
    enabled: true,
    trackingMode: "quantity",
  },
  {
    key: "router",
    label: "Router",
    description:
      "Broadband routers tracked through intake, assignment, sale, and returns.",
    sortOrder: 20,
    enabled: true,
    trackingMode: "serialized",
  },
  {
    key: "smartphone",
    label: "Smartphone",
    description:
      "Handsets tracked by brand and model through intake, assignment, sale, and returns.",
    sortOrder: 40,
    enabled: true,
    trackingMode: "serialized",
    attributesSchema: SMARTPHONE_ATTRIBUTES,
  },
];

/** Legacy type keys retired in favour of unified `router` + category attribute. */
export const LEGACY_ROUTER_TYPE_KEYS = ["router_hbb", "router_obb"] as const;
