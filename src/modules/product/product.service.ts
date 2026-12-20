import type { Product } from "./product.model.ts";

const loadAllProducts = async():Promise<Product[]> => {
    return fakeProducts;
}

    const fakeProducts:Product[] = [
        {
            "storeId": "676000000000000000000001",
            "categoryId": "676000000000000000000002",
            "name": "Fresh Potato",
            "description": "Fresh locally sourced potatoes, perfect for everyday cooking.",
            "unit": "1 kg",
            "imageUrl": "https://example.com/potato.jpg",
            "priceMinor": 6000,
            "discountPriceMinor": 5000,
            "stock": 100,
            "effectivePriceMinor": 5000,
            "isFeatured": true,
            "isDeleted": false,
            "createdAt": "2026-12-20T05:00:00.000Z" ,
            "updatedAt": "2026-12-20T05:00:00.000Z" 
        },
        {
            "storeId": "676000000000000000000001" ,
            "categoryId": "676000000000000000000002" ,
            "name": "Fresh Tomato",
            "description": "Juicy and naturally ripened red tomatoes.",
            "unit": "1 kg",
            "imageUrl": "https://example.com/tomato.jpg",
            "priceMinor": 8000,
            "discountPriceMinor": null,
            "stock": 4,
            "effectivePriceMinor": 8000,
            "isFeatured": false,
            "isDeleted": false,
            "createdAt":"2026-12-20T05:00:00.000Z",
            "updatedAt": "2026-12-20T05:00:00.000Z" 
        },
        {
            "storeId": "676000000000000000000001" ,
            "categoryId": "676000000000000000000003" ,
            "name": "Miniket Rice",
            "description": "Premium quality fine-grain Miniket rice.",
            "unit": "5 kg",
            "imageUrl": "https://example.com/miniket-rice.jpg",
            "priceMinor": 40000,
            "discountPriceMinor": 37500,
            "stock": 0,
            "effectivePriceMinor": 37500,
            "isFeatured": true,
            "isDeleted": false,
            "createdAt": "2026-12-20T05:00:00.000Z" ,
            "updatedAt": "2026-12-20T05:00:00.000Z" 
        }
    ]

export default {
    loadAllProducts,
}