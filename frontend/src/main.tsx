import React from "react";
import ReactDOM from "react-dom/client";
import { WagmiProvider } from "wagmi";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { config } from "./config/web3";
import App from "./App";
import "./index.css";
import { initErrorLogging } from "./lib/logErrors";
import { PluginAuthProvider } from "./components/PluginAuthProvider";

initErrorLogging();

const queryClient = new QueryClient();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <PluginAuthProvider>
          <App />
        </PluginAuthProvider>
      </QueryClientProvider>
    </WagmiProvider>
  </React.StrictMode>
);
