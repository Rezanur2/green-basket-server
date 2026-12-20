import { productCollection, type Product } from "./product.model.ts";

const loadAllProducts = async (): Promise<Product[]> => {
    const cursor = productCollection.find({ isDeleted: false });
    return cursor.toArray();
}

export default {
    loadAllProducts,
}