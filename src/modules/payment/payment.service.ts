import { paymentCollection } from "./payment.model.ts"

const loadAllPayments = async () => {
    const cursor = paymentCollection.find();
    const result = await cursor.toArray();
    return result;
}

export default {
    loadAllPayments
}