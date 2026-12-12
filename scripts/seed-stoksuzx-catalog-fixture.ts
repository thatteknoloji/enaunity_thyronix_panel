import { PrismaClient } from "@prisma/client";

const url = process.env.DATABASE_URL ?? "";
if (process.env.SHARED_CATALOG_STAGING !== "1" || !url.startsWith("file:/tmp/") || !url.includes("ena-shared-catalog-staging.")) {
  throw new Error("Refusing fixture seed outside an isolated /tmp/ena-shared-catalog-staging database.");
}

const prisma = new PrismaClient();
const now = new Date();

async function main() {
  await prisma.category.upsert({
    where: { id: "sc-stage-home" },
    update: { name: "Staging Ev Ürünleri", slug: "staging-ev-urunleri", active: true },
    create: { id: "sc-stage-home", name: "Staging Ev Ürünleri", slug: "staging-ev-urunleri", active: true },
  });
  for (const [id, name, slug] of [
    ["sc-stage-art", "Staging Dekoratif Tablo", "staging-dekoratif-tablo"],
    ["sc-stage-rug", "Staging Halı", "staging-hali"],
  ] as const) {
    await prisma.category.upsert({
      where: { id },
      update: { name, slug, parentId: "sc-stage-home", active: true },
      create: { id, name, slug, parentId: "sc-stage-home", active: true },
    });
  }

  const products = [
    { id: "sc-stage-product-001", name: "Staging Kanvas Tablo Örneği", slug: "staging-kanvas-tablo-001", category: "Staging Dekoratif Tablo", sku: "SC-STAGE-001", image: "/uploads/staging/fixture-cover-001.webp", specs: JSON.stringify([{ name: "Ölçü", value: "Test 30 × 40", unit: "cm" }, { name: "Tedarikçi Alış Fiyatı", value: "fixture-sensitive" }, { name: "internalAccount", value: "fixture-sensitive" }]) },
    { id: "sc-stage-product-002", name: "Staging Halı Örneği", slug: "staging-hali-002", category: "Staging Halı", sku: "SC-STAGE-002", image: "/uploads/staging/fixture-cover-002.webp", specs: JSON.stringify({ "Test malzeme": "Fixture only" }) },
    { id: "sc-stage-product-003", name: "Staging Dekor Ürünü", slug: "staging-dekor-003", category: "Staging Dekoratif Tablo", sku: "SC-STAGE-003", image: "/placeholder.svg", specs: "[]" },
  ];
  for (const item of products) {
    await prisma.product.upsert({
      where: { id: item.id },
      update: { name: item.name, slug: item.slug, category: item.category, sku: item.sku, image: item.image, specs: item.specs, updatedAt: now },
      create: {
        id: item.id,
        name: item.name,
        slug: item.slug,
        category: item.category,
        description: "İzole Shared Catalog staging fixture ürünü. Ticari ürün veya ENA kaynak kaydı değildir.",
        shortDescription: "Yalnızca API entegrasyon testi için örnek kayıt.",
        sku: item.sku,
        barcode: `SC-TEST-${item.id.slice(-3)}`,
        brand: "Fixture",
        modelCode: item.id,
        image: item.image,
        images: JSON.stringify([item.image, "/uploads/staging/fixture-gallery.webp"]),
        specs: item.specs,
        // Sentinel commercial values are deliberately populated to assert API redaction.
        price: 98765,
        costPrice: 43210,
        stock: 999,
        updatedAt: now,
      },
    });
  }

  for (const item of [
    { id: "sc-stage-variant-001a", productId: products[0]!.id, sku: "SC-STAGE-001-A", options: JSON.stringify({ Ölçü: "30×40 cm" }), image: "/uploads/staging/fixture-variant-a.webp", price: 4567, stock: 17 },
    { id: "sc-stage-variant-001b", productId: products[0]!.id, sku: "SC-STAGE-001-B", options: JSON.stringify({ Ölçü: "50×70 cm" }), image: "/uploads/staging/fixture-variant-b.webp", price: 9876, stock: 21 },
    { id: "sc-stage-variant-002a", productId: products[1]!.id, sku: "SC-STAGE-002-A", options: JSON.stringify({ Renk: "Test krem" }), image: "", price: 3333, stock: 8 },
  ]) {
    await prisma.variant.upsert({
      where: { id: item.id },
      update: { ...item, active: true, updatedAt: now },
      create: { ...item, active: true },
    });
  }
  await prisma.sharedCatalogIndexState.upsert({
    where: { id: "products" },
    update: { completed: false, lastRowId: 0 },
    create: { id: "products", completed: false, lastRowId: 0 },
  });
  console.log(JSON.stringify({ fixture: "ena-shared-catalog-staging", categories: 3, products: products.length, variants: 3 }));
}

main().finally(() => prisma.$disconnect());
