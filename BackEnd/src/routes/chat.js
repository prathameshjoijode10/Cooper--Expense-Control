const express = require("express");
const { userAuth } = require("../middleware/adminAuth");
const chatController = require("../controllers/chatController");

const chatRouter = express.Router();

chatRouter.post("/general", userAuth, chatController.generalChat);
chatRouter.post("/group/:groupId", userAuth, chatController.groupChat);

module.exports = chatRouter;
