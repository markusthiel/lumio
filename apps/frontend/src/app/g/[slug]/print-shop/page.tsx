"use client";

/**
 * Lumio — Endkunden-Print-Shop (Galerie)
 *
 * Multi-Step in einer Page (kein Routing zwischen Steps, weil Cart-
 * State sonst verloren ginge):
 *   1. browse — Files der Galerie, Picker-Modal pro File
 *   2. cart — Warenkorb-Review + Adresse + Bezahlmodus + AGB
 *   3. payment — Stripe-Payment (nur bei stripe_connect, sonst sofort
 *      Confirmation)
 *
 * Cart-State lebt im React-State (nicht persistent in localStorage —
 * Endkunden bestellen typisch in einer Session).
 *
 * Pre-Conditions:
 *   - Galerie muss freigeschaltet sein (Visitor-Cookie). Wenn nicht:
 *     Redirect zur Galerie-Hauptseite.
 *   - /g/:slug/print-shop/catalog liefert 404 wenn Print-Shop nicht
 *     verfuegbar — wir zeigen dann eine entsprechende Meldung.
 */
import { use, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { loadStripe, Stripe } from "@stripe/stripe-js";
import { Elements, PaymentElement, useStripe, useElements } from "@stripe/react-stripe-js";
import { printOrderConfirmationPath } from "@/lib/print-order-url";
import { api, ApiError, type PublicFile } from "@/lib/api";
import { shareFilename } from "@/lib/fileLabel";
import { useT, useFormat} from "@/lib/i18n";
import { CropFrame, defaultCropForAspect, type Crop } from "@/components/print-shop/CropFrame";
import type { Formatters } from "@/lib/i18n/format";
import { useErrorText } from "@/lib/error-i18n";
import {
  unitPriceForQuantity,
  aggregateQuantityForVariant,
  buildQuantityByVariantMap,
  shippingPriceForSubtotal,
  willDowngradeTier,
} from "@/lib/print-pricing";
import {
  buildCheckoutCustomerPayload,
  checkoutTaxCodeMode,
  emptyCheckoutForm,
  fieldLabel,
  isCheckoutFormComplete,
  isValidEmail,
  isValidPhone,
} from "@/lib/print-checkout";
import { deliveryCountry, servesCountry } from "@/lib/print-delivery";
import {
  AddressFields,
  FieldRow,
  InvoiceSection,
} from "@/components/print-shop/CheckoutFields";

// Deep quantity-break tiers (e.g. "400 and above") need a generous
// ceiling — must match the server-side cap in print-shop-public.ts.
const MAX_CART_QUANTITY = 999;

type Catalog = Awaited<ReturnType<typeof api.getGalleryPrintShopCatalog>>;
type ProductRow = Catalog["products"][number];
type Variant = ProductRow["variants"][number];
type ShipMethod = Catalog["shipping"][number];

interface CartItem {
  variantId: string;
  fileId: string;
  fileName: string;
  fileThumbUrl: string | null;
  product: ProductRow;
  variant: Variant;
  quantity: number;
  crop: { x: number; y: number; width: number; height: number } | null;
  finishOptionId: string | null;
  finishOptionName: string | null;
}

export default function GalleryPrintShopPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const errText = useErrorText();
  const { slug } = use(params);
  const t = useT();
  const router = useRouter();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [files, setFiles] = useState<PublicFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<"browse" | "cart" | "payment">("browse");
  const [cart, setCart] = useState<CartItem[]>([]);
  const [pickerFiles, setPickerFiles] = useState<PublicFile[] | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const [cat, fls] = await Promise.all([
          api.getGalleryPrintShopCatalog(slug),
          api.listPublicFiles(slug),
        ]);
        setCatalog(cat);
        setFiles(fls.files.filter((f) => f.kind === "image"));
      } catch (err) {
        // 404 = Print-Shop nicht verfuegbar. 401 = Visitor-Cookie fehlt
        // -> Galerie zuerst freischalten.
        const msg = errText(err, t("printShop.error"));
        if (msg.includes("401") || msg.toLowerCase().includes("unauth")) {
          router.replace(`/g/${slug}`);
          return;
        }
        setError(msg);
      }
    })();
  }, [slug, router]);

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="max-w-md w-full rounded-md border border-line-subtle bg-surface-raised p-6 text-center">
          <h1 className="text-lg font-semibold mb-2">{t("printShop.unavailable")}</h1>
          <p className="text-sm text-ink-tertiary mb-4">{error}</p>
          <Link
            href={`/g/${slug}`}
            className="text-sm text-accent hover:underline"
          >
            {t("printShop.backToGallery")}
          </Link>
        </div>
      </div>
    );
  }
  if (!catalog || !files) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-sm text-ink-tertiary">{t("common.loading")}</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-surface-canvas">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6">
        <Header
          slug={slug}
          studioName={catalog.config.studioDisplayName ?? catalog.gallery.title}
          step={step}
          cartCount={cart.reduce((s, i) => s + i.quantity, 0)}
          onGoToCart={() => setStep("cart")}
        />

        {step === "browse" && (
          <BrowseStep
            files={files}
            cart={cart}
            onPickFiles={setPickerFiles}
          />
        )}

        {step === "cart" && (
          <CartStep
            slug={slug}
            cart={cart}
            catalog={catalog}
            onBack={() => setStep("browse")}
            onUpdateCart={setCart}
            onRequirePayment={() => setStep("payment")}
            onConfirmed={(orderNumber, confirmationToken) => {
              router.push(
                printOrderConfirmationPath(slug, orderNumber, confirmationToken)
              );
            }}
          />
        )}

        {pickerFiles && (
          <PickerDialog
            slug={slug}
            files={pickerFiles}
            catalog={catalog}
            cart={cart}
            onClose={() => setPickerFiles(null)}
            onAdd={(items) => {
              setCart((prev) => [...prev, ...items]);
              setPickerFiles(null);
            }}
          />
        )}
      </div>
    </div>
  );
}

// =============================================================================
// Header
// =============================================================================
function Header({
  slug,
  studioName,
  step,
  cartCount,
  onGoToCart,
}: {
  slug: string;
  studioName: string;
  step: string;
  cartCount: number;
  onGoToCart: () => void;
}) {
  const t = useT();
  return (
    <header className="flex items-center justify-between mb-6 pb-4 border-b border-line-subtle">
      <div>
        <h1 className="text-xl font-semibold">{studioName} · Print-Shop</h1>
        <Link
          href={`/g/${slug}`}
          className="text-xs text-accent hover:underline"
        >
          ← {t("printShop.backToGallery")}
        </Link>
      </div>
      {step === "browse" && cartCount > 0 && (
        <button
          type="button"
          onClick={onGoToCart}
          className="px-4 py-2 text-sm rounded bg-accent text-white"
        >
          {t("printShop.cart", { count: cartCount })}
        </button>
      )}
    </header>
  );
}

// =============================================================================
// Browse Step: Files
// =============================================================================
function BrowseStep({
  files,
  cart,
  onPickFiles,
}: {
  files: PublicFile[];
  cart: CartItem[];
  onPickFiles: (files: PublicFile[]) => void;
}) {
  const t = useT();
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  function toggleSelectMode() {
    setSelectMode((v) => !v);
    setSelectedIds(new Set());
  }
  function toggleFile(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-4">
        <p className="text-sm text-ink-tertiary">
          {selectMode ? t("printShop.selectModeHint") : t("printShop.pickImage")}
        </p>
        <button
          type="button"
          onClick={toggleSelectMode}
          className="text-xs text-accent hover:underline shrink-0"
        >
          {selectMode ? t("printShop.selectModeExit") : t("printShop.selectModeEnter")}
        </button>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
        {files.map((f) => {
          const inCart = cart.filter((c) => c.fileId === f.id).length;
          const selected = selectedIds.has(f.id);
          return (
            <button
              key={f.id}
              type="button"
              onClick={() =>
                selectMode ? toggleFile(f.id) : onPickFiles([f])
              }
              className={`relative group rounded overflow-hidden bg-surface-sunken aspect-square hover:opacity-90 transition-opacity ${
                selected ? "ring-2 ring-accent" : ""
              }`}
            >
              {f.thumbUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={f.thumbUrl}
                  alt={shareFilename(f)}
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-xs text-ink-tertiary">
                  {shareFilename(f)}
                </div>
              )}
              {selectMode ? (
                <div
                  className={`absolute top-2 left-2 w-5 h-5 rounded border flex items-center justify-center text-xs font-bold ${
                    selected
                      ? "bg-accent border-accent text-white"
                      : "bg-black/40 border-white/80 text-transparent"
                  }`}
                >
                  ✓
                </div>
              ) : (
                <div className="absolute inset-0 flex items-end justify-end p-2 opacity-0 group-hover:opacity-100 transition-opacity bg-gradient-to-t from-black/50 to-transparent">
                  <span className="text-xs text-white bg-accent px-2 py-1 rounded">
                    {t("printShop.orderBtn")}
                  </span>
                </div>
              )}
              {inCart > 0 && (
                <span className="absolute top-2 right-2 inline-flex items-center justify-center w-6 h-6 rounded-full bg-accent text-white text-xs font-medium">
                  {inCart}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {selectMode && selectedIds.size > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 rounded-full bg-ink-primary text-white px-4 py-2.5 shadow-lg">
          <span className="text-sm">
            {t("printShop.selectedCount", { count: selectedIds.size })}
          </span>
          <button
            type="button"
            onClick={() => {
              const selected = files.filter((f) => selectedIds.has(f.id));
              onPickFiles(selected);
            }}
            className="text-sm font-medium px-3 py-1 rounded-full bg-accent"
          >
            {t("printShop.addSelectedToCart")}
          </button>
        </div>
      )}
    </div>
  );
}

// =============================================================================
// Picker Dialog
// =============================================================================
function PickerDialog({
  files,
  catalog,
  cart,
  onClose,
  onAdd,
}: {
  slug: string;
  files: PublicFile[];
  catalog: Catalog;
  cart: CartItem[];
  onClose: () => void;
  onAdd: (items: CartItem[]) => void;
}) {
  const fmt = useFormat();
  const t = useT();
  const bulk = files.length > 1;
  const file = files[0];
  const [selectedProduct, setSelectedProduct] = useState<ProductRow | null>(
    catalog.products[0] ?? null
  );
  const [selectedVariant, setSelectedVariant] = useState<Variant | null>(
    catalog.products[0]?.variants[0] ?? null
  );
  // Never pre-selected, even when the initial variant has finish
  // options — the customer must explicitly choose one (finishSelectionMissing
  // below enforces this before "add to cart" is allowed).
  const [selectedFinishOptionId, setSelectedFinishOptionId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState(1);
  // Crop-State: aktiv wenn genau EIN Bild gewaehlt ist, die Variante
  // eine fixed aspectRatio hat UND wir die Bild-Pixel kennen (sonst
  // koennten wir nichts constrainen). Bei Mehrfachauswahl wird nicht
  // gecroppt — ein Crop-Editor fuer N verschieden geschnittene Bilder
  // in einem Dialog waere nicht sinnvoll bedienbar; jedes Bild bekommt
  // den unbeschnittenen Default. Default-Crop kommt vom Helper, der
  // User kann ihn (im Single-Modus) via Drag verschieben/resizen.
  const cropActive = !!(
    !bulk &&
    selectedVariant?.aspectRatio &&
    file.width &&
    file.height
  );
  const [crop, setCrop] = useState<Crop | null>(() =>
    cropActive
      ? defaultCropForAspect(
          file.width!,
          file.height!,
          selectedVariant!.aspectRatio!
        )
      : null
  );
  // Wenn die Variante wechselt, setzt CropFrame intern den Crop auf
  // das neue Default zurueck und ruft onChange — wir muessen also nur
  // synchron 'crop' nullen/setzen damit die ueberreichte initialCrop-
  // Prop stimmt.
  useEffect(() => {
    if (cropActive) {
      setCrop(
        defaultCropForAspect(
          file.width!,
          file.height!,
          selectedVariant!.aspectRatio!
        )
      );
    } else {
      setCrop(null);
    }
    // Finish options are per-variant — clear the selection whenever the
    // variant changes (same trigger as the crop reset), never
    // pre-select one. A silent default would let a surcharge (or the
    // wrong finish entirely) through without the customer ever seeing
    // the choice.
    setSelectedFinishOptionId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedVariant?.id, cropActive]);

  const selectedFinishOption = selectedVariant?.finishOptions.find(
    (f) => f.id === selectedFinishOptionId
  );
  // A variant with finish options requires picking one before adding —
  // no silent default, mirrors the server's own requirement.
  const finishSelectionMissing =
    !!selectedVariant?.finishOptions.length && !selectedFinishOption;

  function add() {
    if (!selectedProduct || !selectedVariant) return;
    if (finishSelectionMissing) return;
    onAdd(
      files.map((f) => ({
        variantId: selectedVariant.id,
        fileId: f.id,
        // Nicht f.filename direkt: null, wenn die Galerie dem Kunden
        // keine Dateinamen zeigt. shareFilename() liefert dann einen
        // neutralen Namen aus der Position ("image-012.jpg"), damit die
        // Warenkorb-Zeile und die Bestellung identifizierbar bleiben.
        fileName: shareFilename(f),
        fileThumbUrl: f.thumbUrl,
        product: selectedProduct,
        variant: selectedVariant,
        quantity,
        // Im Bulk-Modus ist der Crop-Editor aus (N verschieden gerahmte
        // Bilder in einem Dialog waeren nicht bedienbar) — aber die
        // Zeile darf trotzdem nicht ohne Crop rausgehen: seit v0.78.0
        // rendert der Worker nur Zeilen MIT Crop, alles andere landet
        // als _UNCROPPED-Original im Druck-ZIP. Eine Bestellung haette
        // sonst halb geschnittene, halb ungeschnittene Dateien.
        //
        // Also pro Datei denselben zentrierten Default berechnen, den
        // der Einzel-Modus als Startwert zeigt — aus den Massen DIESES
        // Bildes, nicht aus denen des zuerst angeklickten. Wer einen
        // eigenen Ausschnitt will, bestellt das Bild einzeln.
        crop: cropActive
          ? crop
          : selectedVariant.aspectRatio && f.width && f.height
          ? defaultCropForAspect(f.width, f.height, selectedVariant.aspectRatio)
          : null,
        finishOptionId: selectedFinishOption?.id ?? null,
        finishOptionName: selectedFinishOption?.name ?? null,
      }))
    );
  }

  // What this variant's total cart quantity would be if this add went
  // through (quantity per photo × number of selected photos) — computed
  // once and reused everywhere below instead of re-aggregating the cart
  // on every reference.
  const projectedQuantity = selectedVariant
    ? aggregateQuantityForVariant(cart, selectedVariant.id) + quantity * files.length
    : quantity * files.length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface-raised rounded-md max-w-2xl w-full max-h-[90vh] overflow-y-auto">
        <div className="grid sm:grid-cols-2 gap-0">
          <div className="bg-black flex items-center justify-center p-2 sm:p-3">
            {bulk && selectedVariant?.aspectRatio ? (
              <p className="text-ui-xs text-ink-tertiary mb-2">
                {t("printShop.bulkCropNote")}
              </p>
            ) : null}
            {bulk ? (
              <div className="grid grid-cols-3 gap-1.5 max-h-[360px] overflow-y-auto p-1">
                {files.map((f) => (
                  <div
                    key={f.id}
                    className="aspect-square bg-surface-sunken rounded overflow-hidden"
                  >
                    {f.thumbUrl && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={f.thumbUrl}
                        alt={shareFilename(f)}
                        className="w-full h-full object-cover"
                      />
                    )}
                  </div>
                ))}
              </div>
            ) : cropActive && file.width && file.height ? (
              <CropFrame
                imageUrl={file.previewUrl ?? file.thumbUrl ?? ""}
                imageWidth={file.width}
                imageHeight={file.height}
                aspectRatio={selectedVariant!.aspectRatio!}
                initialCrop={crop}
                onChange={setCrop}
                maxHeightPx={360}
              />
            ) : (
              file.thumbUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={file.previewUrl ?? file.thumbUrl}
                  alt={shareFilename(file)}
                  className="max-w-full max-h-[360px] object-contain"
                />
              )
            )}
          </div>
          <div className="p-5 space-y-4">
            <h3 className="text-lg font-semibold">
              {bulk
                ? t("printShop.orderPrintBulk", { count: files.length })
                : t("printShop.orderPrint")}
            </h3>

            {catalog.products.length === 0 ? (
              <p className="text-sm text-ink-tertiary">
                {t("printShop.noProducts")}
              </p>
            ) : (
              <>
                <label className="block">
                  <span className="block text-xs text-ink-tertiary mb-1">
                    {t("printShop.product")}
                  </span>
                  <select
                    className="w-full rounded border border-line-subtle bg-surface-raised px-2 py-1.5 text-sm"
                    value={selectedProduct?.id ?? ""}
                    onChange={(e) => {
                      const p = catalog.products.find(
                        (x) => x.id === e.target.value
                      );
                      setSelectedProduct(p ?? null);
                      setSelectedVariant(p?.variants[0] ?? null);
                    }}
                  >
                    {catalog.products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  {selectedProduct?.description && (
                    <span className="block text-xs text-ink-tertiary mt-1">
                      {selectedProduct.description}
                    </span>
                  )}
                </label>

                {selectedProduct &&
                  selectedProduct.variants.length > 0 && (
                    <label className="block">
                      <span className="block text-xs text-ink-tertiary mb-1">
                        {t("printShop.variant")}
                      </span>
                      <select
                        className="w-full rounded border border-line-subtle bg-surface-raised px-2 py-1.5 text-sm"
                        value={selectedVariant?.id ?? ""}
                        onChange={(e) => {
                          const v = selectedProduct.variants.find(
                            (x) => x.id === e.target.value
                          );
                          setSelectedVariant(v ?? null);
                        }}
                      >
                        {selectedProduct.variants.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name} —{" "}
                            {v.priceTiers && v.priceTiers.length > 0
                              ? t("printShop.fromPrice", {
                                  price: formatPrice(fmt, v.priceCents, catalog.config.currency),
                                })
                              : formatPrice(fmt, v.priceCents, catalog.config.currency)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                {selectedVariant && selectedVariant.finishOptions.length > 0 && (
                  <label className="block">
                    <span className="block text-xs text-ink-tertiary mb-1">
                      {t("printShop.finishOption")}
                    </span>
                    <select
                      className="w-full rounded border border-line-subtle bg-surface-raised px-2 py-1.5 text-sm"
                      value={selectedFinishOptionId ?? ""}
                      onChange={(e) => setSelectedFinishOptionId(e.target.value || null)}
                      required
                    >
                      <option value="" disabled>
                        {t("printShop.finishOptionChoose")}
                      </option>
                      {selectedVariant.finishOptions.map((fo) => (
                        <option key={fo.id} value={fo.id}>
                          {fo.priceDeltaCents !== 0
                            ? t("printShop.finishOptionWithSurcharge", {
                                name: fo.name,
                                price: formatPrice(fmt, fo.priceDeltaCents, catalog.config.currency),
                              })
                            : fo.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="block">
                  <span className="block text-xs text-ink-tertiary mb-1">
                    {bulk
                      ? t("printShop.quantityPerPhoto")
                      : t("printShop.quantity")}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={MAX_CART_QUANTITY}
                    value={quantity}
                    onChange={(e) =>
                      setQuantity(
                        Math.max(
                          1,
                          Math.min(MAX_CART_QUANTITY, parseInt(e.target.value, 10) || 1)
                        )
                      )
                    }
                    className="w-24 rounded border border-line-subtle bg-surface-raised px-2 py-1.5 text-sm"
                  />
                  {selectedVariant?.priceTiers && selectedVariant.priceTiers.length > 0 && (
                    <span className="block text-xs text-ink-tertiary mt-1">
                      {t("printShop.perUnitAtQuantity", {
                        // Tier preview reflects what's already in the cart for
                        // this format too, not just the quantity being added
                        // here (quantity per photo × number of photos) —
                        // matches how the server aggregates at checkout.
                        // The finish surcharge (if any) is added on top,
                        // same order of operations as the server.
                        quantity: projectedQuantity,
                        price: formatPrice(
                          fmt,
                          unitPriceForQuantity(selectedVariant, projectedQuantity) +
                            (selectedFinishOption?.priceDeltaCents ?? 0),
                          catalog.config.currency
                        ),
                      })}
                    </span>
                  )}
                </label>

                {bulk && (
                  <p className="text-xs text-ink-tertiary bg-surface-sunken rounded px-2 py-1.5">
                    {t("printShop.bulkCropHint")}
                  </p>
                )}
                {cropActive && (
                  <p className="text-xs text-ink-tertiary bg-surface-sunken rounded px-2 py-1.5">
                    {t("printShop.cropHint")}
                  </p>
                )}

                <div className="text-sm pt-2 border-t border-line-subtle flex justify-between">
                  <span className="text-ink-tertiary">{t("printShop.subtotal")}</span>
                  <span className="font-semibold tabular-nums">
                    {formatPrice(
                      fmt,
                      selectedVariant
                        ? (unitPriceForQuantity(selectedVariant, projectedQuantity) +
                            (selectedFinishOption?.priceDeltaCents ?? 0)) *
                          quantity *
                          files.length
                        : 0,
                      catalog.config.currency
                    )}
                  </span>
                </div>
              </>
            )}

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 px-3 py-2 text-sm rounded border border-line-subtle"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={add}
                disabled={!selectedVariant || finishSelectionMissing}
                className="flex-1 px-3 py-2 text-sm rounded bg-accent text-white disabled:opacity-50"
              >
                {t("printShop.toCart")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// Cart Step
// =============================================================================
function CartStep({
  slug,
  cart,
  catalog,
  onBack,
  onUpdateCart,
  onConfirmed,
}: {
  slug: string;
  cart: CartItem[];
  catalog: Catalog;
  onBack: () => void;
  onUpdateCart: (c: CartItem[]) => void;
  onRequirePayment: () => void;
  onConfirmed: (orderNumber: string, confirmationToken: string) => void;
}) {
  const errText = useErrorText();
  const fmt = useFormat();
  const t = useT();
  // Precomputed once per cart change instead of re-reducing the whole
  // cart inside cart.map() below (was O(n²) for the per-line preview).
  const quantityByVariant = useMemo(() => buildQuantityByVariantMap(cart), [cart]);
  // Default country of the address fields: the one in the studio's legal
  // details, else the first one a shipping method is limited to, else Germany
  // (the project's default market).
  const [form, setForm] = useState(() =>
    emptyCheckoutForm(
      catalog.defaultCountry ??
        catalog.shipping.find((m) => m.countries.length > 0)?.countries[0] ??
        "DE"
    )
  );
  const shippingCountry = deliveryCountry(form);
  const [shippingMethodId, setShippingMethodId] = useState<string>(
    (
      catalog.shipping.find((m) => servesCountry(m, shippingCountry)) ??
      catalog.shipping[0]
    )?.id ?? ""
  );
  const selectedShipping = catalog.shipping.find((m) => m.id === shippingMethodId);
  const isPickup = selectedShipping?.isPickup ?? false;
  const countryServed =
    !selectedShipping || servesCountry(selectedShipping, shippingCountry);
  // Whether the checkout asks for a tax ID, and if it must be given: the
  // studio's setting, and a typed one (a codice fiscale) is only required of
  // customers living in its country.
  const taxCodeMode = checkoutTaxCodeMode(catalog.invoicing, form);
  const [guestNote, setGuestNote] = useState("");
  const [paymentMode, setPaymentMode] = useState<
    "stripe_connect" | "offline_invoice"
  >(catalog.payment.stripeConnectReady ? "stripe_connect" : "offline_invoice");
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stripeIntent, setStripeIntent] = useState<{
    clientSecret: string;
    publishableKey: string;
    stripeAccountId: string;
    orderNumber: string;
    confirmationToken: string;
  } | null>(null);

  // Live-Preis-Berechnung
  const [totals, setTotals] = useState<{
    subtotalCents: number;
    shippingCents: number;
    taxCents: number;
    totalCents: number;
    currency: string;
  } | null>(null);

  // Non-blocking notice: shrinking one line's quantity (or removing it)
  // can push the remaining lines of the same format into a worse tier —
  // see willDowngradeTier(). Purely informational; the authoritative
  // price is always the priceGalleryCart() call above.
  const [tierDowngrade, setTierDowngrade] = useState<{
    variantName: string;
    oldUnitPriceCents: number;
    newUnitPriceCents: number;
  } | null>(null);

  // The studio took a photo of the cart out of the gallery. Shown right away,
  // not only at checkout.
  const [photoUnavailable, setPhotoUnavailable] = useState(false);

  useEffect(() => {
    if (cart.length === 0) return;
    const ctrl = new AbortController();
    (async () => {
      try {
        const r = await api.priceGalleryCart(slug, {
          items: cart.map((c) => ({
            variantId: c.variantId,
            fileId: c.fileId,
            quantity: c.quantity,
            crop: c.crop,
            finishOptionId: c.finishOptionId,
          })),
          shippingMethodId: shippingMethodId || null,
          shippingCountry,
        });
        if (ctrl.signal.aborted) return;
        setTotals(r);
        setPhotoUnavailable(false);
      } catch (err) {
        // Other preview errors are ignored; checkout reports them.
        if (ctrl.signal.aborted) return;
        const code = err instanceof ApiError ? err.code : null;
        setPhotoUnavailable(code === "photo_unavailable");
        // The total of the previous choice must not stay on screen.
        if (code === "shipping_country_unsupported") setTotals(null);
      }
    })();
    return () => ctrl.abort();
  }, [cart, shippingMethodId, shippingCountry, slug]);

  // Always sets or clears the banner — a change that doesn't itself
  // cause a downgrade must still clear a stale one from an earlier
  // action, not leave it showing outdated numbers.
  function checkTierDowngrade(variant: Variant, quantityBefore: number, quantityAfter: number) {
    setTierDowngrade(
      willDowngradeTier(variant, quantityBefore, quantityAfter)
        ? {
            variantName: variant.name,
            oldUnitPriceCents: unitPriceForQuantity(variant, quantityBefore),
            newUnitPriceCents: unitPriceForQuantity(variant, quantityAfter),
          }
        : null
    );
  }

  function removeItem(idx: number) {
    const removed = cart[idx];
    const qtyBefore = quantityByVariant.get(removed.variantId) ?? removed.quantity;
    checkTierDowngrade(removed.variant, qtyBefore, qtyBefore - removed.quantity);
    onUpdateCart(cart.filter((_, i) => i !== idx));
  }
  function updateQty(idx: number, q: number) {
    const it = cart[idx];
    const clamped = Math.max(1, Math.min(MAX_CART_QUANTITY, q));
    const qtyBefore = quantityByVariant.get(it.variantId) ?? it.quantity;
    checkTierDowngrade(it.variant, qtyBefore, qtyBefore - (it.quantity - clamped));
    onUpdateCart(
      cart.map((c, i) => (i === idx ? { ...c, quantity: clamped } : c))
    );
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.checkoutGalleryCart(slug, {
        items: cart.map((c) => ({
          variantId: c.variantId,
          fileId: c.fileId,
          quantity: c.quantity,
          crop: c.crop,
          finishOptionId: c.finishOptionId,
        })),
        shippingMethodId,
        ...buildCheckoutCustomerPayload(catalog.invoicing, form, isPickup),
        paymentMode,
        guestNote: guestNote || undefined,
        acceptedTerms,
      });

      if (r.payment.mode === "stripe_connect") {
        // Never show the confirmation page for an online order nobody was
        // able to pay for.
        if (
          !catalog.payment.stripePublishableKey ||
          !catalog.payment.stripeAccountId
        ) {
          setError(t("apiError.onlinePaymentUnavailable"));
          return;
        }
        setStripeIntent({
          clientSecret: r.payment.clientSecret,
          publishableKey: catalog.payment.stripePublishableKey,
          stripeAccountId: catalog.payment.stripeAccountId,
          orderNumber: r.orderNumber,
          confirmationToken: r.confirmationToken,
        });
      } else {
        // Offline: direkt zur Bestaetigung
        onConfirmed(r.orderNumber, r.confirmationToken);
      }
    } catch (err) {
      setError(errText(err, t("printShop.error")));
    } finally {
      setBusy(false);
    }
  }

  if (cart.length === 0) {
    return (
      <div className="text-center py-12">
        <p className="text-sm text-ink-tertiary mb-4">
          {t("printShop.cartEmpty")}
        </p>
        <button
          type="button"
          onClick={onBack}
          className="px-4 py-2 text-sm rounded border border-line-subtle"
        >
          {t("printShop.cartButtonArrow")}
        </button>
      </div>
    );
  }

  // Wenn Stripe-Intent vorhanden: Payment-Form rendern
  if (stripeIntent) {
    return (
      <StripePaymentStep
        stripeIntent={stripeIntent}
        onSuccess={() =>
          onConfirmed(stripeIntent.orderNumber, stripeIntent.confirmationToken)
        }
        onCancel={() => setStripeIntent(null)}
      />
    );
  }

  return (
    <div className="space-y-5">
      <button
        type="button"
        onClick={onBack}
        className="text-xs text-accent hover:underline"
      >
        {t("printShop.continueShopping")}
      </button>

      {/* Cart-Items */}
      <section className="rounded-md border border-line-subtle bg-surface-raised p-4">
        <h2 className="text-sm font-semibold mb-3">
          {t("printShop.cart", { count: cart.length })}
        </h2>
        {photoUnavailable && (
          <p role="alert" className="mb-3 text-sm text-semantic-danger">
            {t("apiError.photoUnavailable")}
          </p>
        )}
        {tierDowngrade && (
          <div className="rounded-md border border-semantic-warning/30 bg-semantic-warning/8 px-3 py-2 mb-3 text-sm text-semantic-warning flex items-start justify-between gap-2">
            <span>
              {t("printShop.tierDowngradeWarning", {
                variant: tierDowngrade.variantName,
                oldPrice: formatPrice(fmt, tierDowngrade.oldUnitPriceCents, catalog.config.currency),
                newPrice: formatPrice(fmt, tierDowngrade.newUnitPriceCents, catalog.config.currency),
              })}
            </span>
            <button
              type="button"
              onClick={() => setTierDowngrade(null)}
              className="shrink-0"
              aria-label={t("printShop.dismissWarning")}
            >✕</button>
          </div>
        )}
        <ul className="divide-y divide-line-subtle">
          {cart.map((it, idx) => (
            <li
              key={`${it.fileId}-${it.variantId}-${idx}`}
              className="py-3 flex items-center gap-3"
            >
              {it.fileThumbUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={it.fileThumbUrl}
                  alt={it.fileName}
                  className="w-16 h-16 object-cover rounded shrink-0"
                />
              ) : (
                <div className="w-16 h-16 bg-surface-sunken rounded shrink-0" />
              )}
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium truncate">
                  {it.product.name}
                </div>
                <div className="text-xs text-ink-tertiary">
                  {it.variant.name} ({it.variant.widthMm}×{it.variant.heightMm} mm)
                  {it.finishOptionName && ` · ${it.finishOptionName}`}
                </div>
              </div>
              <input
                type="number"
                min={1}
                max={MAX_CART_QUANTITY}
                value={it.quantity}
                onChange={(e) => updateQty(idx, parseInt(e.target.value, 10) || 1)}
                className="w-16 rounded border border-line-subtle bg-surface-raised px-2 py-1 text-sm"
              />
              <div className="text-sm tabular-nums w-20 text-right">
                {formatPrice(
                  fmt,
                  // Tier applies per format across the whole cart, not per
                  // line — look up the precomputed per-variant total
                  // instead of re-aggregating the whole cart per line.
                  // Finish surcharge (if any) is added on top per line.
                  (unitPriceForQuantity(
                    it.variant,
                    quantityByVariant.get(it.variantId) ?? it.quantity
                  ) +
                    (it.variant.finishOptions.find((f) => f.id === it.finishOptionId)
                      ?.priceDeltaCents ?? 0)) *
                    it.quantity,
                  catalog.config.currency
                )}
              </div>
              <button
                type="button"
                onClick={() => removeItem(idx)}
                className="text-xs text-ink-tertiary hover:text-semantic-danger"
                aria-label={t("printShop.remove")}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      </section>

      {/* Dati cliente (Anagrafica) */}
      <section className="rounded-md border border-line-subtle bg-surface-raised p-4">
        <h2 className="text-sm font-semibold mb-3">{t("printShop.customerData")}</h2>
        <div className="grid sm:grid-cols-2 gap-3">
          <FieldRow
            label={t("printShop.firstName")}
            required
            value={form.firstName}
            onChange={(v) => setForm({ ...form, firstName: v })}
            autoComplete="given-name"
          />
          <FieldRow
            label={t("printShop.lastName")}
            required
            value={form.lastName}
            onChange={(v) => setForm({ ...form, lastName: v })}
            autoComplete="family-name"
          />
          <FieldRow
            label={t("printShop.email")}
            type="email"
            required
            value={form.email}
            onChange={(v) => setForm({ ...form, email: v })}
            autoComplete="email"
            error={
              form.email.trim() && !isValidEmail(form.email)
                ? t("printShop.emailInvalid")
                : undefined
            }
          />
          {/* A courier needs a phone number; pickup does not. */}
          <FieldRow
            label={
              isPickup
                ? `${t("printShop.phone")} (${t("printShop.optional")})`
                : t("printShop.phone")
            }
            type="tel"
            required={!isPickup}
            value={form.phone}
            onChange={(v) => setForm({ ...form, phone: v })}
            autoComplete="tel"
            error={
              form.phone.trim() && !isValidPhone(form.phone)
                ? t("printShop.phoneInvalid")
                : undefined
            }
          />
          {taxCodeMode !== "off" && (
            <FieldRow
              label={
                fieldLabel(catalog.invoicing.taxId.label, t("printShop.taxCode")) +
                (taxCodeMode === "optional" ? ` (${t("printShop.optional")})` : "")
              }
              required={taxCodeMode === "required"}
              value={form.taxCode}
              onChange={(v) => setForm({ ...form, taxCode: v.toUpperCase() })}
              className="sm:col-span-2"
            />
          )}
        </div>
        <h3 className="text-xs font-semibold text-ink-secondary mt-4 mb-2">
          {t("printShop.residenceAddress")}
        </h3>
        <AddressFields
          value={form.address}
          onChange={(address) => setForm({ ...form, address })}
        />
      </section>

      {/* Versand */}
      <section className="rounded-md border border-line-subtle bg-surface-raised p-4">
        <h2 className="text-sm font-semibold mb-3">{t("printShop.shipping")}</h2>
        <select
          className="w-full rounded border border-line-subtle bg-surface-raised px-2 py-1.5 text-sm"
          value={shippingMethodId}
          onChange={(e) => setShippingMethodId(e.target.value)}
        >
          {catalog.shipping.map((m) => {
            const price = shippingPriceForSubtotal(m, totals?.subtotalCents ?? null);
            return (
              <option
                key={m.id}
                value={m.id}
                disabled={!servesCountry(m, shippingCountry)}
              >
                {m.name} —{" "}
                {price === 0
                  ? t("printShop.shippingFree")
                  : formatPrice(fmt, price, catalog.config.currency)}
                {m.estimatedDaysMin &&
                  ` (${t("printShop.shippingDays", { min: m.estimatedDaysMin, max: m.estimatedDaysMax ?? m.estimatedDaysMin })})`}
              </option>
            );
          })}
        </select>
        {!countryServed && (
          <p role="alert" className="text-xs text-semantic-danger mt-2">
            {t("apiError.shippingCountryUnsupported")}
          </p>
        )}
        {selectedShipping?.freeShippingThresholdCents != null && totals && (
          <p className="text-xs text-ink-tertiary mt-2">
            {totals.subtotalCents >= selectedShipping.freeShippingThresholdCents
              ? t("printShop.freeShippingReached", {
                  threshold: formatPrice(
                    fmt,
                    selectedShipping.freeShippingThresholdCents,
                    catalog.config.currency
                  ),
                })
              : t("printShop.freeShippingRemaining", {
                  threshold: formatPrice(
                    fmt,
                    selectedShipping.freeShippingThresholdCents,
                    catalog.config.currency
                  ),
                  remaining: formatPrice(
                    fmt,
                    selectedShipping.freeShippingThresholdCents - totals.subtotalCents,
                    catalog.config.currency
                  ),
                })}
          </p>
        )}
        {isPickup ? (
          <div className="mt-3 rounded-md border border-line-subtle bg-surface-sunken px-3 py-2 text-sm text-ink-secondary">
            {t("printShop.pickupNote")}
          </div>
        ) : (
          <div className="mt-3 space-y-3">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.shipToResidence}
                onChange={(e) => setForm({ ...form, shipToResidence: e.target.checked })}
              />
              {t("printShop.shipToResidence")}
            </label>
            {!form.shipToResidence && (
              <>
                <h3 className="text-xs font-semibold text-ink-secondary">
                  {t("printShop.shippingAddress")}
                </h3>
                <AddressFields
                  autoCompletePrefix="shipping"
                  value={form.shippingAddress}
                  onChange={(shippingAddress) => setForm({ ...form, shippingAddress })}
                />
              </>
            )}
          </div>
        )}
      </section>

      {/* Fattura — what it asks depends on the studio's country */}
      <InvoiceSection
        form={form}
        setForm={setForm}
        invoicing={catalog.invoicing}
      />

      {/* Notiz */}
      <section className="rounded-md border border-line-subtle bg-surface-raised p-4">
        <label className="block">
          <span className="block text-sm font-semibold mb-2">
            {t("printShop.note")}
          </span>
          <textarea
            value={guestNote}
            onChange={(e) => setGuestNote(e.target.value)}
            rows={2}
            placeholder={t("printShop.notePlaceholder")}
            className="w-full rounded border border-line-subtle bg-surface-raised px-2 py-1.5 text-sm"
          />
        </label>
      </section>

      {/* Bezahlmodus */}
      <section className="rounded-md border border-line-subtle bg-surface-raised p-4">
        <h2 className="text-sm font-semibold mb-3">{t("printShop.payment")}</h2>
        <div className="space-y-2">
          {catalog.payment.stripeConnectReady && (
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="radio"
                name="payment"
                value="stripe_connect"
                checked={paymentMode === "stripe_connect"}
                onChange={() => setPaymentMode("stripe_connect")}
                className="mt-1"
              />
              <span className="text-sm">
                <strong>{t("printShop.payOnline")}</strong>
                <span className="block text-xs text-ink-tertiary">
                  {t("printShop.payOnlineHint")}
                </span>
              </span>
            </label>
          )}
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="radio"
              name="payment"
              value="offline_invoice"
              checked={paymentMode === "offline_invoice"}
              onChange={() => setPaymentMode("offline_invoice")}
              className="mt-1"
            />
            <span className="text-sm">
              <strong>{t("printShop.payInvoice")}</strong>
              <span className="block text-xs text-ink-tertiary">
                {t("printShop.payInvoiceHint")}
              </span>
            </span>
          </label>
        </div>
      </section>

      {/* Totals */}
      {totals && (
        <section className="rounded-md border border-line-subtle bg-surface-raised p-4">
          <dl className="text-sm space-y-1">
            <div className="flex justify-between">
              <dt className="text-ink-tertiary">{t("printShop.subtotal")}</dt>
              <dd className="tabular-nums">
                {formatPrice(fmt, totals.subtotalCents, totals.currency)}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-ink-tertiary">{t("printShop.shipping")}</dt>
              <dd className="tabular-nums">
                {totals.shippingCents === 0
                  ? t("printShop.shippingFree")
                  : formatPrice(fmt, totals.shippingCents, totals.currency)}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-ink-tertiary">
                {t("printShop.vat")} (
                {catalog.config.vatHandling === "inclusive"
                  ? t("printShop.vatIncluded")
                  : t("printShop.vatAdded")}
                )
              </dt>
              <dd className="tabular-nums">
                {formatPrice(fmt, totals.taxCents, totals.currency)}
              </dd>
            </div>
            <div className="flex justify-between pt-2 border-t border-line-subtle font-semibold">
              <dt>{t("printShop.total")}</dt>
              <dd className="tabular-nums">
                {formatPrice(fmt, totals.totalCents, totals.currency)}
              </dd>
            </div>
          </dl>
        </section>
      )}

      {/* AGB */}
      {(catalog.config.termsUrl || catalog.config.privacyUrl) && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={acceptedTerms}
            onChange={(e) => setAcceptedTerms(e.target.checked)}
            className="mt-1"
          />
          <span>
            {t("printShop.acceptTermsPre")}{" "}
            {catalog.config.termsUrl && (
              <a
                href={catalog.config.termsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent hover:underline"
              >
                {t("printShop.terms")}
              </a>
            )}
            {catalog.config.termsUrl &&
              catalog.config.privacyUrl &&
              ` ${t("printShop.and")} `}
            {catalog.config.privacyUrl && (
              <a
                href={catalog.config.privacyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent hover:underline"
              >
                {t("printShop.privacy")}
              </a>
            )}
            .
          </span>
        </label>
      )}
      {!catalog.config.termsUrl && !catalog.config.privacyUrl && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={acceptedTerms}
            onChange={(e) => setAcceptedTerms(e.target.checked)}
            className="mt-1"
          />
          <span>{t("printShop.confirmNoTerms")}</span>
        </label>
      )}

      {error && (
        <div className="rounded-md border border-semantic-danger/30 bg-semantic-danger/8 px-3 py-2 text-sm text-semantic-danger">
          {error}
        </div>
      )}

      <button
        type="button"
        onClick={submit}
        disabled={
          busy ||
          !acceptedTerms ||
          !countryServed ||
          !isCheckoutFormComplete(catalog.invoicing, form, isPickup)
        }
        className="w-full px-4 py-3 rounded bg-accent text-white font-medium disabled:opacity-50"
      >
        {busy
          ? t("printShop.ordering")
          : paymentMode === "stripe_connect"
            ? t("printShop.toPayment")
            : t("printShop.submitOrder")}
      </button>
    </div>
  );
}

// =============================================================================
// Stripe Payment Step
// =============================================================================
const stripePromises = new Map<string, Promise<Stripe | null>>();
function getStripePromise(
  publishableKey: string,
  stripeAccount: string
): Promise<Stripe | null> {
  const cacheKey = `${publishableKey}::${stripeAccount}`;
  if (!stripePromises.has(cacheKey)) {
    stripePromises.set(
      cacheKey,
      loadStripe(publishableKey, { stripeAccount })
    );
  }
  return stripePromises.get(cacheKey)!;
}

function StripePaymentStep({
  stripeIntent,
  onSuccess,
  onCancel,
}: {
  stripeIntent: {
    clientSecret: string;
    publishableKey: string;
    stripeAccountId: string;
    orderNumber: string;
  };
  onSuccess: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const stripePromise = useMemo(
    () =>
      getStripePromise(
        stripeIntent.publishableKey,
        stripeIntent.stripeAccountId
      ),
    [stripeIntent]
  );

  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={onCancel}
        className="text-xs text-accent hover:underline"
      >
        ← {t("printShop.backToCart")}
      </button>
      <section className="rounded-md border border-line-subtle bg-surface-raised p-4">
        <h2 className="text-sm font-semibold mb-3">{t("printShop.payment")}</h2>
        <Elements
          stripe={stripePromise}
          options={{ clientSecret: stripeIntent.clientSecret }}
        >
          <PaymentForm onSuccess={onSuccess} />
        </Elements>
      </section>
    </div>
  );
}

function PaymentForm({ onSuccess }: { onSuccess: () => void }) {
  const t = useT();
  const stripe = useStripe();
  const elements = useElements();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!stripe || !elements) return;
    setBusy(true);
    setError(null);
    const result = await stripe.confirmPayment({
      elements,
      redirect: "if_required",
    });
    if (result.error) {
      setError(result.error.message ?? t("printShop.paymentFailed"));
      setBusy(false);
      return;
    }
    if (
      result.paymentIntent &&
      (result.paymentIntent.status === "succeeded" ||
        result.paymentIntent.status === "processing")
    ) {
      onSuccess();
    } else {
      setError(t("printShop.unexpectedState"));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <PaymentElement />
      {error && (
        <div className="rounded-md border border-semantic-danger/30 bg-semantic-danger/8 px-3 py-2 text-sm text-semantic-danger">
          {error}
        </div>
      )}
      <button
        type="submit"
        disabled={!stripe || busy}
        className="w-full px-4 py-3 rounded bg-accent text-white font-medium disabled:opacity-50"
      >
        {busy ? t("printShop.processing") : t("printShop.payNow")}
      </button>
    </form>
  );
}

function formatPrice(fmt: Formatters, cents: number, currency = "EUR"): string {
  return fmt.currencyFromMinor(cents, currency);
}
