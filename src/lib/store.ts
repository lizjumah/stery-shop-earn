type DeliveryArea = { name: string; fee: number };

const phone = import.meta.env.VITE_STORE_PHONE?.trim() || "";
const till = import.meta.env.VITE_STORE_MPESA_TILL?.trim() || "";
const deliveryAreas: DeliveryArea[] = [];

// Add approved Lisa Marie delivery zones and fees before enabling local delivery.
export const STORE = {
  phone: /^\+254[17]\d{8}$/.test(phone) ? phone : "",
  whatsapp: /^\+254[17]\d{8}$/.test(phone) ? `https://wa.me/${phone.slice(1)}` : "",
  mpesaTill: /^\d{5,10}$/.test(till) ? till : "",
  deliveryAreas,
  countrywideDelivery: false,
};
