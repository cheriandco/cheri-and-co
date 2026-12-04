import Link from "next/link";
import type { Metadata } from "next";
import { isLiveOrg } from "@/lib/auth/access";
import { can } from "@/lib/auth/roles";
import { getAuthUser } from "@/lib/auth/session";
import { getProducts } from "@/services";
import { ProductForm } from "@/components/product-form";
import { ProductRowActions } from "@/components/product-row-actions";
import type { Product } from "@/types";
import { PageHeader, DashboardCard, DataTable, Money, SectionHeader, StatusBadge } from "@/components/ui";

export const metadata: Metadata = { title: "Products" };

export default async function ProductsPage() {
  const live = await isLiveOrg();
  const role = (await getAuthUser())?.role;
  const canWrite = live && can(role, "products:write");
  const canDelete = live && can(role, "products:delete");
  const products = await getProducts();
  return (
    <div className="stack">
      <PageHeader eyebrow="Catalogue" title="Products" subtitle="The catalogue your team and the B2C reply rules draw on. Stock and orders are kept in Tally Prime, not here." />
      {canWrite && <DashboardCard><SectionHeader title="Add a product" /><ProductForm /></DashboardCard>}
      <DashboardCard flush>
        <DataTable
          rows={products}
          empty={{ title: "No products yet", hint: canWrite ? "Add your first product above to start generating content." : "Products added by your team will appear here." }}
          columns={[
            { header: "Product", primary: true, cell: (p) => <>{live ? <Link href={`/products/${p.id}`}>{p.name}</Link> : p.name}<small>{p.sku}</small></> },
            { header: "Category", cell: (p) => p.category || "—" },
            { header: "Price", cell: (p) => (p.price === null ? "—" : <Money value={p.price} />) },
            { header: "Stock", cell: (p) => <span className="num">{p.stock ?? "—"}</span> },
            { header: "Channels", cell: (p) => p.channels.map((c) => <span className="tag" key={c}>{c}</span>) },
            { header: "Status", cell: (p) => <StatusBadge status={p.status} /> },
            ...(canWrite || canDelete ? [{ header: "Actions", cell: (p: Product) => <ProductRowActions id={p.id} name={p.name} canEdit={canWrite} canDelete={canDelete} /> }] : []),
          ]}
        />
      </DashboardCard>
    </div>
  );
}
