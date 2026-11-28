/**
 * PayPal Button Component
 * 
 * Renders PayPal payment button and handles PayPal SDK integration
 * for the Wool Witch checkout process.
 */

import React, { useRef, useEffect, useState } from 'react';
import { getPayPalConfig, isPayPalConfigured, PayPalErrors } from '../lib/paypalConfig';
import type { CartItem, OrderAddress } from '../types/database';
import type { PayPalNamespace } from '../vite-env.d.ts';

interface PayPalButtonProps {
  // Order data
  cartItems: CartItem[];
  customerInfo: {
    email: string;
    fullName: string;
    address: OrderAddress;
  };
  
  // Callbacks
  // Creates our order and its PayPal order on the server; returns the PayPal order id
  onCreateOrder: () => Promise<string>;
  // Called once the customer approves; the server captures and verifies the payment
  onApprove: (paypalOrderId: string) => Promise<void>;
  onError: (error: string) => void;
  onCancel?: () => void;
  
  // UI options
  disabled?: boolean;
  className?: string;
  style?: {
    layout?: 'vertical' | 'horizontal';
    color?: 'gold' | 'blue' | 'silver' | 'white' | 'black';
    shape?: 'rect' | 'pill';
    height?: number;
  };
}

export const PayPalButton: React.FC<PayPalButtonProps> = ({
  cartItems,
  customerInfo,
  onCreateOrder,
  onApprove,
  onError,
  onCancel,
  disabled = false,
  className = '',
  style = {}
}) => {
  const paypalRef = useRef<HTMLDivElement>(null);
  const configRef = useRef<any>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSDKLoaded, setIsSDKLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [buttonRendered, setButtonRendered] = useState(false);

  // The PayPal button keeps the callbacks it was rendered with, so read the
  // latest ones through a ref.
  const handlersRef = useRef({ onCreateOrder, onApprove });
  handlersRef.current = { onCreateOrder, onApprove };

  useEffect(() => {
    // Check if PayPal is configured
    if (!isPayPalConfigured()) {
      // Debug logging for development only
      if (import.meta.env.DEV) {
        console.error('PayPal Configuration Error:', {
          PROD: import.meta.env.PROD,
          hasClientId: !!import.meta.env.VITE_PAYPAL_CLIENT_ID,
          hasProduction: !!import.meta.env.VITE_PAYPAL_CLIENT_ID_PRODUCTION,
          hasSandbox: !!import.meta.env.VITE_PAYPAL_CLIENT_ID_SANDBOX,
        });
      }
      setError('PayPal is not configured. Please contact support.');
      setIsLoading(false);
      return;
    }

    // Load PayPal SDK if not already loaded
    if (!isSDKLoaded && !error) {
      loadPayPalSDK();
    }
  }, []);

  // Re-render button when dependencies change and SDK is loaded
  useEffect(() => {
    if (isSDKLoaded && window.paypal && !disabled && !error) {
      const shouldRerender = 
        !buttonRendered || 
        JSON.stringify(cartItems) !== JSON.stringify(configRef.current?.cartItems) ||
        JSON.stringify(customerInfo) !== JSON.stringify(configRef.current?.customerInfo);
      
      if (shouldRerender) {
        console.log('Re-rendering PayPal button due to dependency change');
        renderPayPalButton(window.paypal);
      }
    }
  }, [isSDKLoaded, cartItems, customerInfo, disabled, error, buttonRendered]);

  const loadPayPalSDK = async () => {
    try {
      setIsLoading(true);
      setError(null);
      // Reset SDK state so re-setting isSDKLoaded to true reliably triggers
      // the useEffect render (important for retry after errors)
      setIsSDKLoaded(false);
      setButtonRendered(false);

      // Get PayPal client ID from configuration
      const config = getPayPalConfig();
      const clientId = config.clientId;

      console.log('Loading PayPal SDK with client ID:', clientId?.substring(0, 10) + '...');

      // Use the window.loadPayPalSDK function defined in index.html
      if (window.loadPayPalSDK) {
        await window.loadPayPalSDK(clientId);
        console.log('PayPal SDK loaded successfully');
        // Setting isSDKLoaded triggers the useEffect which renders the button.
        // Do NOT call renderPayPalButton here directly — that would cause a
        // race condition where two concurrent renders clear and re-populate
        // the same DOM container, making PayPal show as unavailable.
        setIsSDKLoaded(true);
      } else {
        throw new Error('PayPal SDK loader not available');
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to load PayPal SDK';
      console.error('PayPal SDK loading error:', err);
      setError(errorMessage);
      onError(errorMessage);
    } finally {
      setIsLoading(false);
    }
  };

  const renderPayPalButton = (paypal: PayPalNamespace) => {
    if (!paypalRef.current || disabled) {
      console.log('PayPal button render skipped:', { hasRef: !!paypalRef.current, disabled });
      return;
    }

    try {
      // Clear any existing PayPal button
      paypalRef.current.replaceChildren();
      setButtonRendered(false);
      console.log('Rendering PayPal button...');

      const config = getPayPalConfig();
      
      // Store current config for comparison
      configRef.current = {
        ...config,
        cartItems: JSON.parse(JSON.stringify(cartItems)),
        customerInfo: JSON.parse(JSON.stringify(customerInfo))
      };

      const buttonStyle = {
        layout: style.layout || 'vertical',
        color: style.color || 'gold',
        shape: style.shape || 'rect',
        height: style.height || 45,
        tagline: false,
        ...style
      };

      console.log('PayPal button style:', buttonStyle);
      console.log('Cart items for PayPal:', cartItems.length, 'items');

      const buttonsComponent = paypal.Buttons({
        style: buttonStyle,
      
        // The order and its amount are created on the server from the stored
        // order total; the browser only receives the PayPal order id.
        createOrder: async () => {
          try {
            if (cartItems.length === 0) {
              throw new Error('Cart is empty');
            }
            return await handlersRef.current.onCreateOrder();
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Failed to create PayPal order';
            onError(errorMessage);
            throw error;
          }
        },

        // The server captures the payment and confirms it before the order is marked paid
        onApprove: async (data: any) => {
          try {
            await handlersRef.current.onApprove(data.orderID);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Payment processing failed';
            onError(errorMessage);
          }
        },

        onError: (error: any) => {
          console.error('PayPal error:', error);
          const friendlyMessage = typeof error === 'string' 
            ? PayPalErrors.getErrorMessage(error)
            : 'Payment could not be processed. Please try again.';
          onError(friendlyMessage);
        },

        onCancel: (data: any) => {
          console.log('PayPal payment cancelled:', data);
          if (onCancel) {
            onCancel();
          }
        }
        
      });

      // Render the button and track success
      buttonsComponent.render(paypalRef.current).then(() => {
        console.log('PayPal button rendered successfully');
        setButtonRendered(true);
      }).catch((renderError: any) => {
        console.error('PayPal button render error:', renderError);
        setError('Failed to render PayPal button');
      });

    } catch (error) {
      console.error('PayPal button setup error:', error);
      setError(error instanceof Error ? error.message : 'Failed to setup PayPal button');
    }
  };

  if (error) {
    return (
      <div className={`p-4 bg-red-50 border border-red-200 rounded-lg ${className}`}>
        <div className="flex items-center space-x-2">
          <div className="text-red-600">
            <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 20 20">
              <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
            </svg>
          </div>
          <div>
            <p className="text-red-800 font-medium">PayPal Unavailable</p>
            <p className="text-red-600 text-sm">{error}</p>
            <button 
              onClick={loadPayPalSDK}
              className="mt-2 text-red-600 hover:text-red-800 text-sm underline"
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className={`p-4 bg-gray-50 border border-gray-200 rounded-lg ${className}`}>
        <div className="flex items-center space-x-2">
          <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-rose-600"></div>
          <span className="text-gray-600">Loading PayPal...</span>
        </div>
      </div>
    );
  }

  return (
    <div className={`${className} ${disabled ? 'opacity-50 pointer-events-none' : ''}`}>
      <div ref={paypalRef}></div>
      
      {/* PayPal info */}
      <div className="mt-2 text-xs text-gray-500 text-center">
        Secure payment powered by PayPal
      </div>
    </div>
  );
};

export default PayPalButton;
