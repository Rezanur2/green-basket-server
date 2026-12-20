import app from "./app.ts";
import { connectToMongoDB } from "./config/db.ts";
import { env } from "./config/env.ts";

await connectToMongoDB();

const server = app.listen(env.port, () => {
    console.log(`Server is running on port ${env.port}`);
});