
import mongoose from "mongoose";
import { env } from "./env.js";

export const connectDatabase = async (): Promise<void> => {
    try {
        await mongoose.connect(env.MONGODB_URI, {
            serverSelectionTimeoutMS: 10000
        });

        console.log("MongoDB Atlas connected successfully");
        console.log(`Database: ${mongoose.connection.name}`);
    } catch (error) {
        console.error("MongoDB connection failed:", error);
        throw error;
    }
};

export const disconnectDatabase = async (): Promise<void> => {
    try {
        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
            console.log("MongoDB connection closed cleanly");
        }
    } catch (error) {
        console.error("Error during MongoDB disconnect:", error);
        throw error;
    }
};
