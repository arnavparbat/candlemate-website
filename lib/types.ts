export type Product = {
  id: string;
  name: string;
  price: number;
  description?: string;
  burnTime?: string;
  ingredients?: string;
  wickSize?: string;
  candleDimensions?: string;
  fragrance?: string;
  category: string;
  images: string[];
  available: boolean;
};
export type CartItem = Product & { quantity: number };
export type OrderStatus = "Order Received" | "Preparing" | "Out for Delivery" | "Delivered" | "Payment Pending" | "Payment Failed";
export type Order = {
  id: string;
  customer: { name: string; address: string; phone: string };
  items: CartItem[];
  total: number;
  status: OrderStatus;
  paymentMethod?: string;
  paymentStatus?: "PENDING" | "SUCCESS" | "FAILED";
  transactionId?: string;
  phonepeTransactionId?: string;
  cashfreeOrderId?: string;
  cashfreePaymentId?: string;
  paidAt?: string;
  createdAt: string;
};
export type Store = {
  products: Product[];
  orders: Order[];
  categories?: string[];
  settings: { upiId: string; adminPasswordHash: string };
};
