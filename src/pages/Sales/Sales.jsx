import { useState, useEffect, useRef, useMemo } from 'react';
import { collection, getDocs, doc, setDoc, updateDoc, deleteDoc, increment, serverTimestamp, getDoc, query, where, orderBy, limit, writeBatch } from 'firebase/firestore';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { db } from '../../services/firebase';
import { safeCommit, getResilientBillNumber, syncLatestBillNumber } from '../../services/offlineHelper';
import { getShopInfo, generateBillPDF, generateReloadReceiptPDF, formatBillQty } from '../../services/receiptService';
import { useAuth } from '../../context/AuthContext';
import { getNow, toDateObject, isToday, getTodayDateString, formatSriLankaDateTime, formatSriLankaDate, formatSriLankaTime } from '../../services/timeService';
import { computeDebtorRiskProfiles } from '../../services/aiForecastService';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import Modal from '../../components/ui/Modal';
import {
  FiSearch, FiShoppingCart, FiPlus, FiMinus, FiTrash2,
  FiCreditCard, FiDollarSign, FiUser, FiMaximize, FiPrinter, FiCheckCircle,
  FiFileText, FiHash, FiHome, FiStar, FiEye, FiZap, FiPhoneCall, FiCopy, FiCheck, FiEdit3, FiSettings, FiX, FiPackage
} from 'react-icons/fi';

import './Sales.css';

function getMillingRates() {
  try {
    const saved = localStorage.getItem('smartpos_settings');
    if (saved) {
      const data = JSON.parse(saved);
      return {
        weeRate: data.weeRate !== undefined ? Number(data.weeRate) : 7,
        polRate: data.polRate !== undefined ? Number(data.polRate) : 65
      };
    }
  } catch { }
  return { weeRate: 7, polRate: 65 };
}

// Networks
const NETWORKS = [
  { id: 'dialog', name: 'Dialog', color: '#e11d48', ussdPrefix: '*123*' },
  { id: 'mobitel', name: 'Mobitel', color: '#2563eb', ussdPrefix: '*141*' },
  { id: 'hutch', name: 'Hutch', color: '#ea580c', ussdPrefix: '*144*' },
  { id: 'airtel', name: 'Airtel', color: '#dc2626', ussdPrefix: '*432*' },
  { id: 'slt', name: 'SLT / Broadband', color: '#0d9488', ussdPrefix: '*123*' }
];

// Resilient sequential Bill Number generator (100% offline & online compatible)
const getNextBillNumber = getResilientBillNumber;


export default function Sales() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { user, userData, isOwner } = useAuth();
  const [items, setItems] = useState([]);
  const [debtors, setDebtors] = useState([]);
  const [cart, setCart] = useState(() => {
    try {
      const saved = localStorage.getItem('smartpos_cart');
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('favorites');
  const [debtorSearch, setDebtorSearch] = useState('');
  const [favoriteItemIds, setFavoriteItemIds] = useState(() => {
    try {
      const saved = localStorage.getItem('smartpos_favorites');
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });
  const [activeCartId, setActiveCartId] = useState(null);
  const [customerName, setCustomerName] = useState(location.state?.customerName || '');
  const [customerModal, setCustomerModal] = useState(false);
  const customerInputRef = useRef(null);
  const [currentOrderId, setCurrentOrderId] = useState(location.state?.orderId || null);

  const toggleFavorite = async (item) => {
    const itemId = item.id;
    const isFav = favoriteItemIds.includes(itemId) || item.isFavorite;
    let updatedFavs;
    if (isFav) {
      updatedFavs = favoriteItemIds.filter(id => id !== itemId);
    } else {
      updatedFavs = [...favoriteItemIds, itemId];
    }
    setFavoriteItemIds(updatedFavs);
    localStorage.setItem('smartpos_favorites', JSON.stringify(updatedFavs));

    setItems(prevItems =>
      prevItems.map(i => (i.id === itemId ? { ...i, isFavorite: !isFav } : i))
    );

    try {
      await updateDoc(doc(db, 'items', itemId), {
        isFavorite: !isFav
      });
    } catch (err) {
      console.warn("Could not sync favorite to Firestore:", err);
    }
  };

  // Checkout Multi-step
  const [previewModal, setPreviewModal] = useState(false);
  const [checkoutModal, setCheckoutModal] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [selectedDebtor, setSelectedDebtor] = useState(null);
  const [debtorRiskMap, setDebtorRiskMap] = useState({});
  const riskFetchedRef = useRef(false);
  const [isSuccessModal, setIsSuccessModal] = useState(false);
  const [lastTransactionId, setLastTransactionId] = useState('');
  const [lastBillNumber, setLastBillNumber] = useState(null);
  const [lastBillData, setLastBillData] = useState(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [tenderedAmount, setTenderedAmount] = useState('');

  // Bill Search
  const [billSearchModal, setBillSearchModal] = useState(false);
  const [billSearchQuery, setBillSearchQuery] = useState('');
  const [billSearchResults, setBillSearchResults] = useState([]);
  const [billSearchLoading, setBillSearchLoading] = useState(false);
  const [selectedBill, setSelectedBill] = useState(null);
  const [billDetailModal, setBillDetailModal] = useState(false);

  // Edit Bill
  const [editBillModal, setEditBillModal] = useState(false);
  const [editBillItems, setEditBillItems] = useState([]);
  const [editingBill, setEditingBill] = useState(null);
  const editingBillRef = useRef(null);
  useEffect(() => {
    editingBillRef.current = editingBill;
  }, [editingBill]);

  // Barcode input focus
  const barcodeInputRef = useRef(null);
  const tenderedInputRef = useRef(null);
  const weightInputRef = useRef(null);
  const weightPriceInputRef = useRef(null);
  const weightGramsInputRef = useRef(null);
  const reloadPhoneInputRef = useRef(null);
  const reloadAmountInputRef = useRef(null);

  // Weight entry for weighed items
  const [weightModal, setWeightModal] = useState(false);
  const [weightItem, setWeightItem] = useState(null);
  const [weightMode, setWeightMode] = useState('price'); // 'price' or 'weight'
  const [weightUnit, setWeightUnit] = useState('kg'); // 'kg' or 'g'
  const [weightValue, setWeightValue] = useState(''); // in kg
  const [weightGrams, setWeightGrams] = useState(''); // in grams
  const [weightPrice, setWeightPrice] = useState(''); // in Rs

  useEffect(() => {
    if (weightModal) {
      setTimeout(() => {
        if (weightMode === 'price') {
          weightPriceInputRef.current?.focus();
          weightPriceInputRef.current?.select();
        } else if (weightUnit === 'g') {
          weightGramsInputRef.current?.focus();
          weightGramsInputRef.current?.select();
        } else {
          weightInputRef.current?.focus();
          weightInputRef.current?.select();
        }
      }, 50);
    }
  }, [weightModal, weightMode, weightUnit]);

  useEffect(() => {
    if (customerModal) {
      setTimeout(() => {
        customerInputRef.current?.focus();
        customerInputRef.current?.select();
      }, 50);
    }
  }, [customerModal]);

  // Custom Item Modal (නොමැති භාණ්ඩ)
  const [customItemModal, setCustomItemModal] = useState(false);
  const [customItemName, setCustomItemName] = useState('');
  const [customItemMarkedPrice, setCustomItemMarkedPrice] = useState('');
  const [customItemPrice, setCustomItemPrice] = useState('');
  const [customItemQty, setCustomItemQty] = useState('1');
  const customItemPriceRef = useRef(null);

  const handleOpenQuickCustomItem = () => {
    setCustomItemName('වෙනත් භාණ්ඩ');
    setCustomItemMarkedPrice('');
    setCustomItemPrice('');
    setCustomItemQty('1');
    setCustomItemModal(true);
    setTimeout(() => {
      if (customItemPriceRef.current) {
        customItemPriceRef.current.focus();
        customItemPriceRef.current.select();
      }
    }, 100);
  };

  // Edit Cart Item Price/Discount Modal
  const [editCartItemModal, setEditCartItemModal] = useState(false);
  const [editingCartItem, setEditingCartItem] = useState(null);
  const [editMarkedPrice, setEditMarkedPrice] = useState('');
  const [editSellPrice, setEditSellPrice] = useState('');

  // Milling Modal State (වී කෙටීම / පොල් කෙටීම)
  const [millingModal, setMillingModal] = useState(false);
  const [millingType, setMillingType] = useState('wee'); // 'wee' (Rs 7/kg) or 'pol' (Rs 65/kg)
  const [millingKg, setMillingKg] = useState('');
  const [millingRate, setMillingRate] = useState('7');
  const millingKgInputRef = useRef(null);

  const handleOpenMillingModal = (type = 'wee') => {
    const rates = getMillingRates();
    setMillingType(type);
    setMillingRate(type === 'wee' ? String(rates.weeRate) : String(rates.polRate));
    setMillingKg('');
    setMillingModal(true);
    setTimeout(() => {
      if (millingKgInputRef.current) {
        millingKgInputRef.current.focus();
      }
    }, 100);
  };

  const handleSelectMillingType = (type) => {
    const rates = getMillingRates();
    setMillingType(type);
    setMillingRate(type === 'wee' ? String(rates.weeRate) : String(rates.polRate));
    if (millingKgInputRef.current) {
      millingKgInputRef.current.focus();
    }
  };

  const handleAddMillingToCart = () => {
    const kg = parseFloat(millingKg);
    const rate = parseFloat(millingRate) || (millingType === 'wee' ? 7 : 65);
    if (!kg || kg <= 0) {
      alert('කරුණාකර නිවැරදි කිලෝග්‍රෑම් ගණනක් (Kg) ඇතුළත් කරන්න.');
      return;
    }

    const subtotal = kg * rate;
    const name = millingType === 'wee' ? `වී කෙටීම (${kg} Kg)` : `පොල් කෙටීම (${kg} Kg)`;
    const cartId = `milling_${millingType}_${Date.now()}`;

    const millingItem = {
      id: `milling_${millingType}_${Date.now()}`,
      cartId,
      name,
      markedPrice: rate,
      sellPrice: rate,
      quantity: kg,
      subtotal,
      stock: 999999,
      isMilling: true,
      millingType,
      unitRate: rate
    };

    setCart([millingItem, ...cart]);
    setActiveCartId(cartId);
    setMillingModal(false);
    setMillingKg('');
    setSearch('');
  };

  const handleOpenEditCartItem = (item) => {
    setEditingCartItem(item);
    setEditMarkedPrice(item.markedPrice ? String(item.markedPrice) : String(item.sellPrice));
    setEditSellPrice(String(item.sellPrice));
    setEditCartItemModal(true);
  };

  const handleSaveCartItemPrice = () => {
    if (!editingCartItem) return;
    const newSellPrice = parseFloat(editSellPrice);
    if (!newSellPrice || newSellPrice <= 0) {
      alert('කරුණාකර නිවැරදි විකුණුම් මිලක් ඇතුළත් කරන්න');
      return;
    }
    const newMarkedPrice = editMarkedPrice ? parseFloat(editMarkedPrice) : newSellPrice;

    setCart(cart.map(c => {
      const match = c.cartId ? c.cartId === editingCartItem.cartId : c.id === editingCartItem.id;
      if (match) {
        return {
          ...c,
          markedPrice: newMarkedPrice,
          sellPrice: newSellPrice
        };
      }
      return c;
    }));
    setEditCartItemModal(false);
    setEditingCartItem(null);
  };

  const handleAddCustomItem = () => {
    const name = customItemName.trim() || 'වෙනත් භාණ්ඩ';
    const price = parseFloat(customItemPrice);
    const qty = parseInt(customItemQty) || 1;
    const markedPrice = customItemMarkedPrice ? parseFloat(customItemMarkedPrice) : price;

    if (!price || price <= 0) {
      alert('කරුණාකර නිවැරදි මිලක් ඇතුළත් කරන්න (Enter valid price)');
      return;
    }

    const cartId = `custom_${Date.now()}`;
    const customItem = {
      id: cartId,
      cartId,
      name: name,
      markedPrice: markedPrice,
      sellPrice: price,
      quantity: qty,
      stock: 999999,
      isCustom: true
    };

    setCart([customItem, ...cart]);
    setActiveCartId(cartId);
    setCustomItemModal(false);
    setCustomItemName('');
    setCustomItemMarkedPrice('');
    setCustomItemPrice('');
    setCustomItemQty('1');
  };

  // Bag Modal State [0]
  const [bagModal, setBagModal] = useState(false);
  const [bagPrice, setBagPrice] = useState('');
  const bagPriceInputRef = useRef(null);

  const handleOpenBagModal = () => {
    setBagPrice('');
    setBagModal(true);
    setTimeout(() => {
      bagPriceInputRef.current?.focus();
      bagPriceInputRef.current?.select();
    }, 100);
  };

  const handleConfirmBag = () => {
    const price = parseFloat(bagPrice);
    if (!price || price <= 0) {
      alert('කරුණාකර බෑග් එකේ මිල ඇතුළත් කරන්න (Enter bag price)');
      return;
    }
    const cartId = `bag_${Date.now()}`;
    const bagItem = {
      id: cartId,
      cartId,
      name: 'බෑග්',
      markedPrice: price,
      sellPrice: price,
      quantity: 1,
      stock: 999999,
      isCustom: true,
      isBag: true
    };
    setCart(prev => [bagItem, ...prev]);
    setActiveCartId(cartId);
    setBagModal(false);
    setBagPrice('');
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  };

  // Reload Modal State on Sales Page
  const [reloadModal, setReloadModal] = useState(false);
  const [reloadPhone, setReloadPhone] = useState('');
  const [reloadNetwork, setReloadNetwork] = useState('dialog');
  const [reloadAmount, setReloadAmount] = useState('');
  const [reloadCommissionRate, setReloadCommissionRate] = useState('4.0');
  const [reloadCopied, setReloadCopied] = useState(false);

  // Reload Search & History in Modal
  const [reloadTab, setReloadTab] = useState('new');
  const [reloadModalSearch, setReloadModalSearch] = useState('');
  const [reloadModalDate, setReloadModalDate] = useState('');
  const [reloadModalHistory, setReloadModalHistory] = useState([]);
  const [reloadModalLoading, setReloadModalLoading] = useState(false);

  const fetchReloadModalHistory = async () => {
    setReloadModalLoading(true);
    try {
      const reloadSnap = await getDocs(collection(db, 'reloads'));
      const history = reloadSnap.docs
        .map(doc => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => (b.timestamp?.seconds || 0) - (a.timestamp?.seconds || 0));
      setReloadModalHistory(history);
    } catch (err) {
      console.error("Error fetching reload history for modal:", err);
    } finally {
      setReloadModalLoading(false);
    }
  };

  const handleOpenReloadModal = () => {
    setReloadModal(true);
    fetchReloadModalHistory();
    setTimeout(() => {
      reloadAmountInputRef.current?.focus();
      reloadAmountInputRef.current?.select();
    }, 100);
  };

  const handleReloadPhoneChange = (val) => {
    setReloadPhone(val);
    const clean = val.trim();
    if (clean.startsWith('077') || clean.startsWith('076') || clean.startsWith('074')) {
      setReloadNetwork('dialog');
    } else if (clean.startsWith('071') || clean.startsWith('070')) {
      setReloadNetwork('mobitel');
    } else if (clean.startsWith('078') || clean.startsWith('072')) {
      setReloadNetwork('hutch');
    } else if (clean.startsWith('075')) {
      setReloadNetwork('airtel');
    }

    // When 10 digits are typed, auto-advance to amount field
    if (clean.length === 10) {
      setTimeout(() => {
        reloadAmountInputRef.current?.focus();
        reloadAmountInputRef.current?.select();
      }, 60);
    }
  };

  const selectedNetObj = NETWORKS.find(n => n.id === reloadNetwork) || NETWORKS[0];
  const ussdCode = reloadPhone && reloadAmount ? `${selectedNetObj.ussdPrefix}${reloadPhone.trim()}*${reloadAmount.trim()}#` : '';

  const handleCopyUSSD = () => {
    if (!ussdCode) return;
    navigator.clipboard.writeText(ussdCode);
    setReloadCopied(true);
    setTimeout(() => setReloadCopied(false), 2000);
  };

  const handleAddReloadToCart = () => {
    const cleanPhone = reloadPhone.trim();
    const numAmount = parseFloat(reloadAmount);

    if (!numAmount || numAmount <= 0) {
      alert("කරුණාකර නිවැරදි මුදලක් ඇතුළත් කරන්න (Valid Amount).");
      reloadAmountInputRef.current?.focus();
      return;
    }

    const selectedNet = NETWORKS.find(n => n.id === reloadNetwork) || NETWORKS[0];
    const cartId = `reload_${Date.now()}`;
    const displayName = cleanPhone ? `${selectedNet.name} Reload (${cleanPhone})` : `${selectedNet.name} Reload`;

    const reloadCartItem = {
      id: `reload_${reloadNetwork}_${Date.now()}`,
      cartId,
      name: displayName,
      sellPrice: numAmount,
      quantity: 1,
      subtotal: numAmount,
      isReload: true,
      phone: cleanPhone || 'N/A',
      network: reloadNetwork,
      amount: numAmount,
      commissionRate: parseFloat(reloadCommissionRate) || 4.0,
      profit: numAmount * ((parseFloat(reloadCommissionRate) || 4.0) / 100)
    };

    setCart([reloadCartItem, ...cart]);
    setActiveCartId(cartId);
    setReloadModal(false);
    setReloadPhone('');
    setReloadAmount('');
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  };

  const handleDirectQuickReload = async () => {
    const cleanPhone = reloadPhone.trim();
    const numAmount = parseFloat(reloadAmount);

    if (!numAmount || numAmount <= 0) {
      alert("කරුණාකර නිවැරදි මුදලක් ඇතුළත් කරන්න (Valid Amount).");
      reloadAmountInputRef.current?.focus();
      return;
    }

    try {
      setActionLoading(true);
      const billNumber = await getNextBillNumber();
      const reloadId = `RLD${Date.now()}`;
      const selectedNet = NETWORKS.find(n => n.id === reloadNetwork) || NETWORKS[0];
      const commRate = parseFloat(reloadCommissionRate) || 4.0;
      const profit = numAmount * (commRate / 100);
      const displayName = cleanPhone ? `${selectedNet.name} Reload (${cleanPhone})` : `${selectedNet.name} Reload`;

      const reloadRecord = {
        billNumber,
        phone: cleanPhone || 'N/A',
        network: reloadNetwork,
        amount: numAmount,
        commissionRate: commRate,
        profit,
        paymentMethod: 'cash',
        cashierId: userData?.uid || 'unknown',
        cashierName: userData?.name || 'Cashier',
        timestamp: serverTimestamp(),
        date: getNow()
      };

      await safeCommit(setDoc(doc(db, 'reloads', reloadId), reloadRecord));

      const transactionData = {
        billNumber,
        items: [{
          id: `reload_${reloadNetwork}`,
          name: displayName,
          sellPrice: numAmount,
          quantity: 1,
          subtotal: numAmount,
          isReload: true
        }],
        total: numAmount,
        paymentMethod: 'cash',
        cashierId: userData?.uid || 'unknown',
        cashierName: userData?.name || 'Cashier',
        timestamp: serverTimestamp(),
        status: 'completed',
        isReload: true,
        reloadPhone: cleanPhone || 'N/A',
        reloadNetwork: reloadNetwork
      };

      await safeCommit(setDoc(doc(db, 'transactions', `TXN_RLD_${Date.now()}`), transactionData));

      try {
        const qSession = query(collection(db, 'cashSessions'), where('status', '==', 'open'));
        const sessionSnap = await getDocs(qSession);
        if (!sessionSnap.empty) {
          const openDoc = sessionSnap.docs[0];
          const existingEntries = openDoc.data().entries || [];
          const saleEntry = {
            type: 'in',
            isSale: true,
            isReload: true,
            amount: numAmount,
            note: cleanPhone ? `${selectedNet.name} Reload #${cleanPhone}` : `${selectedNet.name} Reload`,
            billNumber,
            time: getNow().toISOString()
          };
          await updateDoc(doc(db, 'cashSessions', openDoc.id), {
            entries: [...existingEntries, saleEntry]
          });
        }
      } catch (csErr) {
        console.warn("Could not sync reload to cash session:", csErr);
      }

      setReloadModal(false);
      setReloadPhone('');
      setReloadAmount('');
      setTimeout(() => barcodeInputRef.current?.focus(), 50);
      generateReloadReceiptPDF(reloadRecord);
    } catch (err) {
      console.error("Failed quick reload:", err);
      alert("රීලෝඩ් එක සටහන් කිරීම අසාර්ථකයි: " + err.message);
    } finally {
      setActionLoading(false);
    }
  };


  // Persist cart to localStorage
  useEffect(() => {
    localStorage.setItem('smartpos_cart', JSON.stringify(cart));
  }, [cart]);

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true);
      try {
        const itemSnapshot = await getDocs(collection(db, 'items'));
        const loadedItems = itemSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        setItems(loadedItems);

        const debtorSnapshot = await getDocs(collection(db, 'debtors'));
        const loadedDebtors = debtorSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        loadedDebtors.sort((a, b) => (Number(a.debtorNo) || 9999) - (Number(b.debtorNo) || 9999));
        setDebtors(loadedDebtors);

        try {
          const settingsSnap = await getDoc(doc(db, 'settings', 'general'));
          if (settingsSnap.exists()) {
            localStorage.setItem('smartpos_settings', JSON.stringify(settingsSnap.data()));
          }
        } catch (sErr) {
          console.warn("Could not sync settings in Sales:", sErr);
        }

        // Synchronize bill counter with cloud to prevent old bill numbers
        syncLatestBillNumber().catch(() => {});

        // Initialize from orders page if navigating from 'Bill It'
        if (location.state?.orderItems) {
          if (location.state.orderId) {
            setCurrentOrderId(location.state.orderId);
          }
          if (location.state.customerName) {
            setCustomerName(location.state.customerName);
          }
          const initialCart = location.state.orderItems.map(orderItem => {
            const matchedItem = loadedItems.find(i => i.id === orderItem.id);
            return {
              ...orderItem,
              sellPrice: orderItem.price || orderItem.sellPrice || 0,
              stock: matchedItem ? matchedItem.stock : 999,
              itemNo: matchedItem ? matchedItem.itemNo : null
            };
          });
          setCart(initialCart);

          // Clear location state to prevent reload loops
          window.history.replaceState({}, document.title);
        }

        // Initialize edit bill if navigating with editBill from Ledger or other screens
        if (location.state?.editBill) {
          handleOpenEditBill(location.state.editBill, loadedItems, loadedDebtors);
          window.history.replaceState({}, document.title);
        }

      } catch (err) {
        console.error(err);
      } finally {
        setLoading(false);
      }
    };
    fetchData();
  }, []);

  // Helper: get default debtor (prefer #1, then debtor named 'වෙනත් ණය', then first debtor)
  const getDefaultDebtor = (debtorList = debtors) => {
    if (!debtorList || debtorList.length === 0) return null;
    return debtorList.find(d => Number(d.debtorNo) === 1) ||
           debtorList.find(d => d.name?.includes('වෙනත්') || d.name?.toLowerCase().includes('other')) ||
           debtorList[0];
  };

  // Automatically pre-select default debtor (e.g. #1 වෙනත් ණය) when payment method is credit (only for new sales)
  useEffect(() => {
    if (paymentMethod === 'credit' && !selectedDebtor && debtors.length > 0 && !editingBill) {
      const def = getDefaultDebtor(debtors);
      if (def) {
        setSelectedDebtor(def);
      }
    }
  }, [paymentMethod, debtors, selectedDebtor, editingBill]);

  // Lazy-load AI Debtor Risk Profiles when Credit mode or Checkout modal is opened
  useEffect(() => {
    if ((paymentMethod !== 'credit' && !checkoutModal) || debtors.length === 0 || riskFetchedRef.current) return;
    riskFetchedRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        const [payRes, txnRes, relRes] = await Promise.allSettled([
          getDocs(collection(db, 'debtor_payments')),
          getDocs(query(collection(db, 'transactions'), where('paymentMethod', '==', 'credit'))),
          getDocs(query(collection(db, 'reloads'), where('paymentMethod', '==', 'credit')))
        ]);
        if (cancelled) return;
        const payDocs = payRes.status === 'fulfilled' ? payRes.value.docs : [];
        const txnDocs = txnRes.status === 'fulfilled' ? txnRes.value.docs : [];
        const reloadDocs = relRes.status === 'fulfilled' ? relRes.value.docs : [];
        const profiles = computeDebtorRiskProfiles(debtors, payDocs, txnDocs, reloadDocs, getNow(), {
          payFetchOk: payRes.status === 'fulfilled'
        });
        setDebtorRiskMap(profiles);
      } catch (err) {
        console.warn('Could not compute debtor risk profiles in Sales:', err);
      }
    })();
    return () => { cancelled = true; };
  }, [paymentMethod, checkoutModal, debtors]);

  // F1 keyboard shortcut, Arrow Key navigation + Enter OK for Bill Preview / Checkout Modal
  // AND + / - keys to change cart item quantity
  useEffect(() => {
    const handleKeyDown = (e) => {
      const isAnyModalOpen = previewModal || checkoutModal || customerModal || weightModal || customItemModal || editCartItemModal || billSearchModal || billDetailModal || editBillModal || reloadModal || millingModal || bagModal;

      // 1. If NO modal is open: handle + and - keys for active cart item quantity
      if (!isAnyModalOpen) {
        const isPlusKey = e.key === '+' || e.key === '=' || e.code === 'NumpadAdd';
        const isMinusKey = e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract';

        if (isPlusKey || isMinusKey) {
          const activeTag = document.activeElement?.tagName;
          const isSearchFocused = document.activeElement === barcodeInputRef.current;
          const isInputFocused = isSearchFocused || ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag);

          // If user is inside search input AND search box is empty OR user is not in any input field:
          if ((isSearchFocused && search.trim() === '') || !isInputFocused) {
            e.preventDefault();
            if (cart.length === 0) return;

            // Find active item (or top item cart[0])
            const targetItem = cart.find(c => (c.cartId ? c.cartId === activeCartId : c.id === activeCartId)) || cart[0];
            if (!targetItem) return;

            if (isPlusKey) {
              updateQuantity(targetItem.id, 1, targetItem.cartId);
            } else if (isMinusKey) {
              updateQuantity(targetItem.id, -1, targetItem.cartId);
            }
            return;
          }
        }

        const isStarKey = e.key === '*' || e.code === 'NumpadMultiply';
        const isSlashKey = e.key === '/' || e.code === 'NumpadDivide';
        const isDotKey = e.key === '.' || e.code === 'NumpadDecimal';

        if (isStarKey || isSlashKey || isDotKey) {
          const activeTag = document.activeElement?.tagName;
          const isSearchFocused = document.activeElement === barcodeInputRef.current;
          const isInputFocused = isSearchFocused || ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag);

          if ((isSearchFocused && search.trim() === '') || !isInputFocused) {
            e.preventDefault();
            if (isStarKey) {
              handleOpenMillingModal('wee');
            } else if (isSlashKey) {
              handleOpenMillingModal('pol');
            } else if (isDotKey) {
              handleOpenQuickCustomItem();
            }
            return;
          }
        }

        // 0 key → Open Bag price modal
        const isZeroKey = e.key === '0' || e.code === 'Digit0' || e.code === 'Numpad0';
        if (isZeroKey) {
          const activeTag2 = document.activeElement?.tagName;
          const isSearchFocused2 = document.activeElement === barcodeInputRef.current;
          const isInputFocused2 = isSearchFocused2 || ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag2);
          if ((isSearchFocused2 && search.trim() === '') || !isInputFocused2) {
            e.preventDefault();
            handleOpenBagModal();
            return;
          }
        }

        // Auto-focus search input when barcode scanner or user starts typing on main screen (if not in input)
        const activeTag = document.activeElement?.tagName;
        const isInputActive = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
        if (!isInputActive && barcodeInputRef.current) {
          if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key && e.key.length === 1 && e.key !== ' ' && e.key !== '*' && e.key !== '/' && e.key !== '.') {
            barcodeInputRef.current.focus();
          }
        }
      }

      // Press ',' -> Open Reload Modal (when no modal is open)
      // Allow even if barcode input is focused (comma is not a valid barcode character)
      if (!isAnyModalOpen && (e.key === ',' || e.code === 'Comma')) {
        const isBarcodeFocused = document.activeElement === barcodeInputRef.current;
        const activeTag = document.activeElement?.tagName;
        const isOtherInputFocused = !isBarcodeFocused && (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT');
        if (!isOtherInputFocused) {
          e.preventDefault();
          handleOpenReloadModal();
          return;
        }
      }

      const methods = ['cash', 'credit', 'home_use'];

      // Press F1 -> Toggle Bill Preview Modal (Open if closed & cart has items, Close if open)
      if (e.key === 'F1') {
        e.preventDefault();
        setPreviewModal(prev => {
          if (!prev) {
            if (cart.length > 0) return true;
            return false;
          }
          return false;
        });
        return;
      }

      // If Customer Name Modal is open: handle Enter to save, Escape to close
      if (customerModal) {
        if (e.key === 'Enter') {
          e.preventDefault();
          setCustomerModal(false);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setCustomerModal(false);
          return;
        }
      }

      // If Bag Modal is open: handle Enter to confirm, Escape to close
      if (bagModal) {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleConfirmBag();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setBagModal(false);
          setBagPrice('');
          setTimeout(() => barcodeInputRef.current?.focus(), 50);
          return;
        }
      }

      // If Milling Modal is open: handle Arrow keys to switch between 'wee' (වී කෙටීම) and 'pol' (පොල් කෙටීම), Escape to close
      if (millingModal) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          handleSelectMillingType('wee');
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          handleSelectMillingType('pol');
          return;
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          handleSelectMillingType(millingType === 'wee' ? 'pol' : 'wee');
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setMillingModal(false);
          setTimeout(() => barcodeInputRef.current?.focus(), 50);
          return;
        }
      }

      // If Weight Modal is open: handle Escape key to close, Left/Right Arrow keys, and K / G shortcut keys
      if (weightModal) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setWeightModal(false);
          setWeightItem(null);
          setWeightValue('');
          setWeightGrams('');
          setWeightPrice('');
          setTimeout(() => barcodeInputRef.current?.focus(), 50);
          return;
        }

        // K key -> Switch to Kilograms (kg)
        if (e.key === 'k' || e.key === 'K') {
          e.preventDefault();
          setWeightMode('weight');
          setWeightUnit('kg');
          setTimeout(() => {
            weightInputRef.current?.focus();
            weightInputRef.current?.select();
          }, 50);
          return;
        }

        // G key -> Switch to Grams (g)
        if (e.key === 'g' || e.key === 'G') {
          e.preventDefault();
          setWeightMode('weight');
          setWeightUnit('g');
          setTimeout(() => {
            weightGramsInputRef.current?.focus();
            weightGramsInputRef.current?.select();
          }, 50);
          return;
        }

        // Left / Right Arrow keys to switch between "මුදල අනුව (By Price)" and "බර අනුව (By Weight)"
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          setWeightMode('weight');
          return;
        }

        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setWeightMode('price');
          return;
        }
      }

      // If Bill Preview Modal or Checkout Modal is open: handle Arrow keys & Enter key
      if (previewModal || checkoutModal) {
        // Arrow Right or Arrow Down -> Move selection to next bill type (Cash -> Credit -> Home Use)
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          setPaymentMethod(prev => {
            const idx = methods.indexOf(prev);
            const nextIdx = (idx + 1) % methods.length;
            return methods[nextIdx];
          });
          return;
        }

        // Arrow Left or Arrow Up -> Move selection to previous bill type (Home Use -> Credit -> Cash)
        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault();
          setPaymentMethod(prev => {
            const idx = methods.indexOf(prev);
            const prevIdx = (idx - 1 + methods.length) % methods.length;
            return methods[prevIdx];
          });
          return;
        }

        // Enter Key -> OK / Confirm Selection
        if (e.key === 'Enter') {
          // If in preview modal: confirm bill type and open checkout modal, auto-focus tendered amount
          if (previewModal) {
            e.preventDefault();
            setPreviewModal(false);
            setCheckoutModal(true);
            // Auto-focus tendered amount input after modal renders
            setTimeout(() => {
              tenderedInputRef.current?.focus();
              tenderedInputRef.current?.select();
            }, 100);
            return;
          }
          // If in checkout modal: execute checkout or update bill
          if (checkoutModal) {
            const isSearchingDebtor = document.activeElement?.placeholder?.includes('Search by name');
            const isCustomerInputFocused = document.activeElement?.className?.includes('cart-customer-input') || document.activeElement?.placeholder?.includes('පාරිභෝගික');
            if (!isSearchingDebtor && !isCustomerInputFocused) {
              e.preventDefault();
              const activeEdit = editingBillRef.current || editingBill;
              if (activeEdit) {
                handleUpdateBill(true, activeEdit);
              } else {
                handleCheckout();
              }
              return;
            }
          }
        }

        // Escape Key -> Close modal
        if (e.key === 'Escape') {
          e.preventDefault();
          setPreviewModal(false);
          setCheckoutModal(false);
          return;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cart, activeCartId, search, customerName, customerModal, previewModal, checkoutModal, weightModal, weightItem, weightMode, weightUnit, weightValue, customItemModal, editCartItemModal, billSearchModal, billDetailModal, editBillModal, reloadModal, paymentMethod, tenderedAmount, selectedDebtor, items, bagModal, bagPrice, millingModal, millingType, editingBill]);

  const handleCloseWeightModal = () => {
    setWeightModal(false);
    setWeightItem(null);
    setWeightValue('');
    setWeightGrams('');
    setWeightPrice('');
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  };

  const handleWeightKgChange = (val, item = weightItem) => {
    setWeightValue(val);
    const kg = parseFloat(val);
    if (!isNaN(kg) && kg >= 0) {
      setWeightGrams(String(Math.round(kg * 1000)));
      if (item && item.sellPrice) {
        setWeightPrice((kg * item.sellPrice).toFixed(2));
      }
    } else {
      setWeightGrams('');
      setWeightPrice('');
    }
  };

  const handleWeightGramsChange = (val, item = weightItem) => {
    setWeightGrams(val);
    const g = parseFloat(val);
    if (!isNaN(g) && g >= 0) {
      const kg = Math.round((g / 1000) * 10000) / 10000;
      setWeightValue(String(kg));
      if (item && item.sellPrice) {
        setWeightPrice(((g / 1000) * item.sellPrice).toFixed(2));
      }
    } else {
      setWeightValue('');
      setWeightPrice('');
    }
  };

  const handleWeightPriceChange = (val, item = weightItem) => {
    setWeightPrice(val);
    const price = parseFloat(val);
    if (!isNaN(price) && price >= 0 && item && item.sellPrice > 0) {
      const kg = price / item.sellPrice;
      const roundedKg = Math.round(kg * 1000) / 1000;
      setWeightValue(String(roundedKg));
      setWeightGrams(String(Math.round(kg * 1000)));
    } else {
      setWeightValue('');
      setWeightGrams('');
    }
  };

  const addToCart = (item) => {
    if (item.name?.includes('වී කෙටීම')) {
      handleOpenMillingModal('wee');
      return;
    }
    if (item.name?.includes('පොල් කෙටීම')) {
      handleOpenMillingModal('pol');
      return;
    }

    if (item.stock <= 0) {
      alert("Item out of stock!");
      return;
    }

    // Weighed items need weight input
    if (item.itemType === 'weighed') {
      setWeightItem(item);
      setWeightValue('');
      setWeightGrams('');
      setWeightPrice('');
      setWeightModal(true);
      setSearch('');
      return;
    }

    const markedPrice = item.markedPrice ? Number(item.markedPrice) : Number(item.sellPrice);

    setCart(prevCart => {
      const existingIndex = prevCart.findIndex(c => c.id === item.id);
      if (existingIndex !== -1) {
        const existingInCart = prevCart[existingIndex];
        if (existingInCart.quantity >= item.stock) {
          alert("Maximum stock reached!");
          return prevCart;
        }
        const updatedItem = { ...existingInCart, quantity: existingInCart.quantity + 1 };
        const newCart = [updatedItem, ...prevCart.filter((_, idx) => idx !== existingIndex)];
        setActiveCartId(updatedItem.cartId || updatedItem.id);
        return newCart;
      } else {
        const cartId = item.cartId || `cart_${item.id}_${Date.now()}`;
        const newItem = { ...item, markedPrice, quantity: 1, cartId };
        setActiveCartId(cartId);
        return [newItem, ...prevCart];
      }
    });

    setSearch('');
    setTimeout(() => {
      if (barcodeInputRef.current) {
        barcodeInputRef.current.focus();
      }
    }, 50);
  };

  const addWeighedToCart = () => {
    const weight = parseFloat(weightValue);
    if (!weight || weight <= 0) {
      alert('කරුණාකර වලංගු බරක් හෝ මුදලක් ඇතුලත් කරන්න (Please enter a valid weight or amount).');
      return;
    }
    if (weight > weightItem.stock) {
      alert(`තොගයේ ඇත්තේ ${weightItem.stock} kg පමණි! (Only ${weightItem.stock} kg available in stock!)`);
      return;
    }

    // Always add as new line with unique cartId — at the TOP
    const cartId = `${weightItem.id}_${Date.now()}`;
    const markedPrice = weightItem.markedPrice ? Number(weightItem.markedPrice) : Number(weightItem.sellPrice);
    setCart([{ ...weightItem, markedPrice, quantity: weight, cartId }, ...cart]);
    setActiveCartId(cartId);
    handleCloseWeightModal();
    setSearch('');
  };

  const removeFromCart = (itemId, cartId, itemName) => {
    const confirmMsg = itemName
      ? `"${itemName}" භාණ්ඩය කරත්තයෙන් ඉවත් කිරීමට අවශ්‍යද?`
      : 'මෙම භාණ්ඩය කරත්තයෙන් ඉවත් කිරීමට අවශ්‍යද?';
    if (window.confirm(confirmMsg)) {
      setCart(prevCart => {
        const filtered = prevCart.filter(item => cartId ? item.cartId !== cartId : item.id !== itemId);
        if (filtered.length > 0) {
          setActiveCartId(filtered[0].cartId || filtered[0].id);
        } else {
          setActiveCartId(null);
        }
        return filtered;
      });
    }
  };

  const updateQuantity = (itemId, delta, cartId) => {
    setCart(prevCart => {
      const targetIndex = prevCart.findIndex(item => cartId ? item.cartId === cartId : item.id === itemId);
      if (targetIndex === -1) return prevCart;

      const item = prevCart[targetIndex];
      const step = item.itemType === 'weighed' ? 0.1 : 1;
      const newQty = Math.round((item.quantity + (delta > 0 ? step : -step)) * 100) / 100;

      // Do NOT remove item when quantity is 1 and minus is pressed (make no change)
      const minQty = item.itemType === 'weighed' ? 0.01 : 1;
      if (newQty < minQty) {
        return prevCart;
      }

      if (newQty > item.stock) {
        alert("Maximum stock reached!");
        return prevCart;
      }

      const updated = [...prevCart];
      updated[targetIndex] = { ...item, quantity: newQty };
      setActiveCartId(item.cartId || item.id);
      return updated;
    });
  };

  const updateWeightDirectly = (cartId, newWeight) => {
    const weight = parseFloat(newWeight);
    if (isNaN(weight) || weight < 0) return;
    setCart(cart.map(item => {
      if (item.cartId === cartId) {
        if (weight > item.stock) return item;
        return { ...item, quantity: weight };
      }
      return item;
    }));
  };

  const updateMillingWeightDirectly = (cartId, newKg) => {
    const kg = parseFloat(newKg);
    if (isNaN(kg) || kg <= 0) return;
    setCart(cart.map(item => {
      if (item.cartId === cartId) {
        const subtotal = kg * item.unitRate;
        const baseName = item.millingType === 'pol' ? 'පොල් කෙටීම' : 'වී කෙටීම';
        return {
          ...item,
          quantity: kg,
          subtotal,
          name: `${baseName} (${kg} Kg)`
        };
      }
      return item;
    }));
  };

  const isCreditMode = paymentMethod === 'credit';
  const subtotal = useMemo(() => {
    return cart.reduce((acc, item) => {
      const mPrice = item.markedPrice ? Number(item.markedPrice) : Number(item.sellPrice);
      const cPrice = item.cashPrice !== undefined ? Number(item.cashPrice) : Number(item.sellPrice);
      const effectivePrice = (isCreditMode && mPrice > cPrice) ? mPrice : cPrice;
      return acc + (effectivePrice * (Number(item.quantity) || 0));
    }, 0);
  }, [cart, isCreditMode]);

  // Helper: get effective barcode for an item (stored barcode OR auto-generated ITM{itemNo})
  const getEffectiveBarcode = (item) => {
    if (item.barcode && item.barcode.trim()) return item.barcode.trim().toLowerCase();
    if (item.itemNo !== undefined && item.itemNo !== null) return `itm${item.itemNo}`;
    return null;
  };

  const favoriteCount = useMemo(() => {
    return items.filter(i => favoriteItemIds.includes(i.id) || i.isFavorite).length;
  }, [items, favoriteItemIds]);

  const filteredItems = useMemo(() => {
    if (!search) return [];
    const s = search.toLowerCase().trim();
    const cleanS = s.replace('#', '').replace('itm', '').replace('item', '').replace('no', '').trim();
    const matches = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const effectiveBarcode = getEffectiveBarcode(item);
      const isMatch = (
        (item.name && item.name.toLowerCase().includes(s)) ||
        (effectiveBarcode && (effectiveBarcode === s || effectiveBarcode.includes(s))) ||
        (item.itemNo !== undefined && item.itemNo !== null && (item.itemNo.toString() === cleanS || item.itemNo.toString() === s)) ||
        (item.category && item.category.toLowerCase().includes(s))
      );
      if (isMatch) {
        matches.push(item);
        if (matches.length >= 40) break; // Limit dropdown list to 40 items for smooth 60fps rendering
      }
    }
    return matches;
  }, [search, items]);

  const gridDisplayItems = useMemo(() => {
    if (selectedCategory === 'favorites') {
      return items.filter(item => favoriteItemIds.includes(item.id) || item.isFavorite);
    }
    if (selectedCategory) {
      return items.filter(item => (item.category || '').trim() === selectedCategory);
    }
    if (search) {
      const s = search.toLowerCase().trim();
      const cleanS = s.replace('#', '').replace('itm', '').replace('item', '').replace('no', '').trim();
      return items.filter(item => {
        const effectiveBarcode = getEffectiveBarcode(item);
        return (
          (item.name && item.name.toLowerCase().includes(s)) ||
          (effectiveBarcode && effectiveBarcode.includes(s)) ||
          (item.category && item.category.toLowerCase().includes(s)) ||
          (item.itemNo !== undefined && item.itemNo !== null && (item.itemNo.toString() === cleanS || item.itemNo.toString().includes(cleanS)))
        );
      });
    }
    return items;
  }, [items, selectedCategory, search, favoriteItemIds]);

  const handleSearchKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const rawSearch = search.trim();
      if (!rawSearch) return;

      const cleanSearch = rawSearch.toLowerCase();
      const cleanNumStr = cleanSearch.replace('#', '').replace('itm', '').replace('item', '').replace('no', '').trim();

      // 1. Exact Barcode Match (Scanned barcode)
      // Check stored barcode field OR fallback ITM{itemNo} auto-generated pattern
      const exactBarcodeMatch = items.find(item => {
        // Check stored barcode (exact)
        if (item.barcode && item.barcode.trim().toLowerCase() === cleanSearch) return true;
        // Check auto-generated ITM{itemNo} pattern (for items saved without explicit barcode)
        if (item.itemNo !== undefined && item.itemNo !== null) {
          const autoBarcode = `itm${item.itemNo}`;
          if (autoBarcode === cleanSearch) return true;
        }
        return false;
      });

      if (exactBarcodeMatch) {
        addToCart(exactBarcodeMatch);
        setSearch('');
        if (exactBarcodeMatch.itemType !== 'weighed') {
          setTimeout(() => barcodeInputRef.current?.focus(), 50);
        }
        return;
      }

      // 2. Exact Item Number Match (#1, 1, ITM1)
      const exactItemNoMatch = items.find(item =>
        item.itemNo !== undefined && (
          String(item.itemNo) === cleanNumStr ||
          String(item.itemNo) === rawSearch ||
          `itm${item.itemNo}` === cleanSearch
        )
      );

      if (exactItemNoMatch) {
        addToCart(exactItemNoMatch);
        setSearch('');
        if (exactItemNoMatch.itemType !== 'weighed') {
          setTimeout(() => barcodeInputRef.current?.focus(), 50);
        }
        return;
      }

      // 3. Fallback: single result in filtered list
      if (filteredItems.length === 1) {
        addToCart(filteredItems[0]);
        setSearch('');
        if (filteredItems[0].itemType !== 'weighed') {
          setTimeout(() => barcodeInputRef.current?.focus(), 50);
        }
        return;
      }
    }
  };


  const handleCheckout = async () => {
    const activeEdit = editingBillRef.current || editingBill;
    if (activeEdit) {
      return handleUpdateBill(true, activeEdit);
    }
    if (cart.length === 0) return;

    if (paymentMethod === 'cash') {
      const tendered = parseFloat(tenderedAmount) || 0;
      if (!tenderedAmount || Math.round(tendered * 100) < Math.round(subtotal * 100)) {
        alert(`මුදලින් ගෙවීමේදී දුන් මුදල අවම වශයෙන් මුළු මුදල (Rs. ${subtotal.toFixed(2)}) ට සමාන හෝ වැඩි විය යුතුය.`);
        return;
      }
    }

    setActionLoading(true);

    try {
      // Get next bill number
      const billNumber = await getNextBillNumber();

      const transactionId = `TXN${Date.now()}`;
      const isCreditMode = paymentMethod === 'credit';
      const finalDebtor = isCreditMode ? (selectedDebtor || getDefaultDebtor(debtors)) : null;
      const upfrontPayment = isCreditMode ? (parseFloat(tenderedAmount) || 0) : 0;
      const rawCreditAmount = Math.max(0, subtotal - upfrontPayment);
      // Remove cents from credit amount (ශත ඉවත් කර කෙලින් රුපියල් මුදල පමණක් ණය ලෙස එකතු කිරීම)
      const creditAmount = isCreditMode ? Math.floor(rawCreditAmount) : 0;

      const cartItems = cart.map(item => {
        const mPrice = item.markedPrice ? Number(item.markedPrice) : Number(item.sellPrice);
        const cPrice = item.cashPrice !== undefined ? Number(item.cashPrice) : Number(item.sellPrice);
        const effectivePrice = (isCreditMode && mPrice > cPrice) ? mPrice : cPrice;
        const invCost = items.find(it => it.id === item.id)?.purchasePrice;
        const purchasePrice = Number(item.purchasePrice !== undefined ? item.purchasePrice : (invCost || 0));
        return {
          id: item.id,
          itemNo: item.itemNo || null,
          name: item.name,
          purchasePrice: isNaN(purchasePrice) ? 0 : purchasePrice,
          markedPrice: mPrice,
          cashPrice: cPrice,
          sellPrice: effectivePrice,
          quantity: Number(item.quantity),
          subtotal: effectivePrice * Number(item.quantity)
        };
      });

      const effectiveCustomerName = customerName.trim() || ((isCreditMode && finalDebtor) ? finalDebtor.name : null);

      const transactionData = {
        billNumber,
        items: cartItems,
        total: subtotal,
        paymentMethod,
        tenderedAmount: parseFloat(tenderedAmount) || (paymentMethod === 'cash' ? subtotal : 0),
        paidAmount: paymentMethod === 'cash' ? subtotal : upfrontPayment,
        creditAmount: isCreditMode ? creditAmount : 0,
        customerName: effectiveCustomerName,
        debtorId: (isCreditMode && finalDebtor) ? finalDebtor.id : null,
        debtorNo: (isCreditMode && finalDebtor) ? (finalDebtor.debtorNo ?? null) : null,
        debtorName: (isCreditMode && finalDebtor) ? finalDebtor.name : null,
        debtorPhone: (isCreditMode && finalDebtor) ? (finalDebtor.phone || '') : null,
        cashierId: userData?.uid || 'unknown',
        cashierName: userData?.name || 'Unknown',
        timestamp: serverTimestamp(),
        date: getNow(),
        status: 'completed'
      };

      // Use Firestore writeBatch to commit all updates in a single lightning-fast network request
      const batch = writeBatch(db);

      // 1. Transaction doc
      const txnRef = doc(db, 'transactions', transactionId);
      batch.set(txnRef, transactionData);

      // 2. Debtor totalOwed update if credit
      if (paymentMethod === 'credit' && finalDebtor) {
        const debtorRef = doc(db, 'debtors', finalDebtor.id);
        batch.set(debtorRef, {
          totalOwed: increment(creditAmount),
          lastCreditDate: serverTimestamp(),
          updatedAt: serverTimestamp()
        }, { merge: true });
      }

      // 3. Update stock and extra docs in batch
      for (const item of cart) {
        if (item.isReload) {
          const reloadId = `RLD${Date.now()}_${Math.floor(Math.random() * 1000)}`;
          const numAmount = item.sellPrice || item.amount;
          const commRate = item.commissionRate || 4.0;
          const profit = item.profit || (numAmount * (commRate / 100));

          const reloadRecord = {
            billNumber,
            phone: item.phone,
            network: item.network || 'dialog',
            amount: numAmount,
            commissionRate: commRate,
            profit,
            paymentMethod,
            cashierId: userData?.uid || 'unknown',
            cashierName: userData?.name || 'Cashier',
            timestamp: serverTimestamp(),
            date: getNow()
          };

          if (paymentMethod === 'credit' && finalDebtor) {
            reloadRecord.debtorId = finalDebtor.id;
            reloadRecord.debtorNo = finalDebtor.debtorNo ?? null;
            reloadRecord.debtorName = finalDebtor.name;
          }

          const rRef = doc(db, 'reloads', reloadId);
          batch.set(rRef, reloadRecord);
        } else if (item.isMilling || (item.name && (item.name.includes('වී කෙටීම') || item.name.includes('පොල් කෙටීම')))) {
          const millingId = `MIL${Date.now()}_${Math.floor(Math.random() * 1000)}`;
          const millingType = item.millingType || (item.name?.includes('පොල්') ? 'pol' : 'wee');
          const millingRecord = {
            billNumber,
            millingType,
            name: item.name,
            kg: parseFloat(item.quantity) || 1,
            rate: parseFloat(item.sellPrice) || (millingType === 'pol' ? 65 : 7),
            total: (parseFloat(item.sellPrice) || 0) * (parseFloat(item.quantity) || 1),
            paymentMethod,
            cashierId: userData?.uid || 'unknown',
            cashierName: userData?.name || 'Cashier',
            timestamp: serverTimestamp(),
            date: getNow()
          };
          const mRef = doc(db, 'millingRecords', millingId);
          batch.set(mRef, millingRecord);
        } else if (item.id && !item.isCustom) {
          const itemRef = doc(db, 'items', item.id);
          batch.set(itemRef, {
            stock: increment(-item.quantity)
          }, { merge: true });
        }
      }

      // Commit ALL writes in ONE single parallel request!
      await safeCommit(batch.commit());

      // Non-blocking background sync for cash session & order completion
      const cashReceived = paymentMethod === 'cash' ? subtotal : (paymentMethod === 'credit' ? upfrontPayment : 0);
      if (cashReceived > 0) {
        (async () => {
          try {
            const currentUid = user?.uid || userData?.uid;
            const qSession = query(collection(db, 'cashSessions'), where('status', '==', 'open'));
            const sessionSnap = await getDocs(qSession);
            if (!sessionSnap.empty) {
              const openDoc = sessionSnap.docs.find(d => d.data().cashierId === currentUid) || sessionSnap.docs[0];
              const sessData = openDoc.data();
              const existingEntries = sessData.entries || [];
              const formattedBillNo = String(billNumber).padStart(6, '0');
              const saleNote = paymentMethod === 'cash' 
                ? `Bill #${formattedBillNo}` 
                : `Bill #${formattedBillNo} (ණය බිලට දුන් මුදල / Credit Upfront)`;
              const saleEntry = {
                type: 'in',
                isSale: true,
                amount: cashReceived,
                note: saleNote,
                billNumber: billNumber,
                time: getNow().toISOString()
              };
              await updateDoc(doc(db, 'cashSessions', openDoc.id), {
                entries: [...existingEntries, saleEntry]
              });
            }
          } catch (csErr) {
            console.warn("Could not sync sale with active cash session:", csErr);
          }
        })();
      }

      const orderIdToComplete = currentOrderId || location.state?.orderId;
      if (orderIdToComplete) {
        updateDoc(doc(db, 'orders', orderIdToComplete), { status: 'completed' }).catch(() => {});
      }

      // Store bill data for receipt
      const billData = {
        billNumber,
        items: cartItems,
        total: subtotal,
        paymentMethod,
        tenderedAmount: parseFloat(tenderedAmount) || (paymentMethod === 'cash' ? subtotal : 0),
        paidAmount: paymentMethod === 'cash' ? subtotal : upfrontPayment,
        creditAmount: isCreditMode ? creditAmount : 0,
        cashierName: userData?.name || 'Unknown',
        customerName: effectiveCustomerName,
        debtorName: paymentMethod === 'credit' ? finalDebtor?.name : null,
        debtorId: paymentMethod === 'credit' ? finalDebtor?.id : null,
        debtorNo: paymentMethod === 'credit' ? (finalDebtor?.debtorNo ?? null) : null,
        date: getNow()
      };

      // Instantly update in-memory debtor total debt
      if (paymentMethod === 'credit' && finalDebtor) {
        setDebtors(prev => prev.map(d => d.id === finalDebtor.id ? { ...d, totalOwed: (Number(d.totalOwed) || 0) + creditAmount } : d));
      }

      setLastTransactionId(transactionId);
      setLastBillNumber(billNumber);
      setLastBillData(billData);
      setCheckoutModal(false);
      setCart([]);
      setCurrentOrderId(null);
      setSelectedDebtor(null);
      setPaymentMethod('cash');
      setDebtorSearch('');
      setTenderedAmount('');
      setCustomerName('');

      // Auto-print receipt immediately
      generateBillPDF(billData);

      setIsSuccessModal(true);

      // Instantly update in-memory stock with zero network lag
      setItems(prevItems => prevItems.map(it => {
        const cItem = cart.find(c => c.id === it.id);
        if (cItem) {
          return { ...it, stock: (parseFloat(it.stock) || 0) - (parseFloat(cItem.quantity) || 0) };
        }
        return it;
      }));
    } catch (err) {
      console.error(err);
      alert(err.message || "Failed to process transaction.");
    } finally {
      setActionLoading(false);
    }
  };

  // Print receipt as PDF
  const handlePrintReceipt = () => {
    if (lastBillData) {
      generateBillPDF(lastBillData);
    }
  };

  // Bill Search Functions - Optimized to fetch recent records with limit
  const handleBillSearch = async (overrideQuery) => {
    const queryToUse = (overrideQuery !== undefined ? overrideQuery : billSearchQuery).trim();
    setBillSearchLoading(true);
    try {
      const cleanQuery = queryToUse.toLowerCase();
      let results = [];

      if (!cleanQuery || cleanQuery === 'l' || cleanQuery === 'last' || cleanQuery === 'latest') {
        // 'L' / 'l' or empty query -> return recent 40 bills starting from the latest downwards
        try {
          const qLatest = query(collection(db, 'transactions'), orderBy('billNumber', 'desc'), limit(40));
          const snap = await getDocs(qLatest);
          results = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        } catch (err) {
          const qFallback = query(collection(db, 'transactions'), orderBy('timestamp', 'desc'), limit(40));
          const snap = await getDocs(qFallback);
          results = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        }
      } else {
        const searchNum = parseInt(cleanQuery, 10);
        if (!isNaN(searchNum) && String(searchNum) === cleanQuery) {
          // Exact bill number match via indexed query
          try {
            const qExact = query(collection(db, 'transactions'), where('billNumber', '==', searchNum), limit(5));
            const snap = await getDocs(qExact);
            results = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          } catch (e) {}
        }

        // If no results found yet (e.g. debtorName search or padded query), search recent 150 transactions
        if (results.length === 0) {
          let recentDocs = [];
          try {
            const qRecent = query(collection(db, 'transactions'), orderBy('billNumber', 'desc'), limit(150));
            const snap = await getDocs(qRecent);
            recentDocs = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          } catch (err) {
            const qFallback = query(collection(db, 'transactions'), orderBy('timestamp', 'desc'), limit(150));
            const snap = await getDocs(qFallback);
            recentDocs = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          }

          results = recentDocs.filter(txn => {
            if (!isNaN(searchNum) && txn.billNumber && txn.billNumber === searchNum) return true;
            if (txn.billNumber && String(txn.billNumber).padStart(6, '0').includes(cleanQuery)) return true;
            if (txn.debtorName && txn.debtorName.toLowerCase().includes(cleanQuery)) return true;
            if (txn.customerName && txn.customerName.toLowerCase().includes(cleanQuery)) return true;
            return false;
          });
        }
      }

      setBillSearchResults(results);
    } catch (err) {
      console.error('Bill search error:', err);
      alert('Failed to search bills.');
    } finally {
      setBillSearchLoading(false);
    }
  };

  const handleOpenEditBill = (bill, customItems = null, customDebtors = null) => {
    setSelectedBill(bill);
    setCustomerName(bill.customerName || bill.debtorName || '');
    setTenderedAmount(bill.tenderedAmount !== undefined && bill.tenderedAmount !== null ? String(bill.tenderedAmount) : '');
    const inventoryItems = customItems || items;
    const debtorList = customDebtors || debtors;
    // Map bill items to cart format so they load directly into the main Cart UI
    const isCreditBill = bill.paymentMethod === 'credit';
    const cartItems = (bill.items || []).map((bItem, idx) => {
      const matched = inventoryItems.find(i => 
        (bItem.id && i.id === bItem.id) || 
        (bItem.itemNo && i.itemNo && i.itemNo === bItem.itemNo) ||
        (bItem.name && i.name && i.name.trim().toLowerCase() === bItem.name.trim().toLowerCase())
      );

      let cashPrice = bItem.cashPrice !== undefined && bItem.cashPrice !== null ? Number(bItem.cashPrice) : null;
      let markedPrice = bItem.markedPrice !== undefined && bItem.markedPrice !== null ? Number(bItem.markedPrice) : null;

      if (matched) {
        if (markedPrice === null || isNaN(markedPrice) || markedPrice <= 0) {
          markedPrice = Number(matched.markedPrice || matched.sellPrice || 0);
        }
        if (cashPrice === null || isNaN(cashPrice)) {
          // If the bill was credit, bItem.sellPrice was stored as credit/marked price.
          // matched.sellPrice from inventory holds the true discounted cash price!
          cashPrice = Number(matched.sellPrice || 0);
        }
      }

      // If still not determined, fallback to bItem.sellPrice
      if (cashPrice === null || isNaN(cashPrice)) {
        cashPrice = Number(bItem.sellPrice) || 0;
      }
      if (markedPrice === null || isNaN(markedPrice) || markedPrice <= 0) {
        markedPrice = Number(bItem.markedPrice || matched?.markedPrice || bItem.sellPrice) || cashPrice;
      }

      // If this was a credit bill and inventory has a lower cash sellPrice than the bill's credit sellPrice:
      // use the inventory cash price for cash mode
      if (isCreditBill && matched && Number(matched.sellPrice) > 0 && Number(matched.sellPrice) < Number(bItem.sellPrice)) {
        cashPrice = Number(matched.sellPrice);
        markedPrice = Math.max(markedPrice, Number(bItem.sellPrice));
      }

      const baseSellPrice = cashPrice;

      return {
        id: bItem.id || matched?.id || `EDIT_ITEM_${idx}_${Date.now()}`,
        cartId: `edit_${idx}_${Date.now()}`,
        name: bItem.name,
        markedPrice: markedPrice,
        cashPrice: baseSellPrice,
        sellPrice: baseSellPrice,
        quantity: Number(bItem.quantity) || 1,
        stock: matched ? matched.stock : 999,
        itemNo: bItem.itemNo || matched?.itemNo || null,
        itemType: matched?.itemType || bItem.itemType || 'non-weighed',
        unitRate: bItem.unitRate || matched?.unitRate || null,
        isCustom: bItem.isCustom || false,
        isReload: bItem.isReload || false,
        isMilling: bItem.isMilling || false
      };
    });

    const matchingDebtor = (bill.debtorId && debtorList.find(d => d.id === bill.debtorId)) ||
                          (bill.debtorName && debtorList.find(d => (d.name || '').trim().toLowerCase() === (bill.debtorName || '').trim().toLowerCase())) ||
                          null;

    setCart(cartItems);
    setSelectedDebtor(matchingDebtor);
    const editObj = {
      id: bill.id,
      billNumber: bill.billNumber,
      originalItems: bill.items || [],
      originalTotal: Number(bill.total) || 0,
      originalPaymentMethod: bill.paymentMethod || 'cash',
      originalTenderedAmount: Number(bill.tenderedAmount) || 0,
      originalCreditAmount: bill.creditAmount !== undefined ? Math.floor(Number(bill.creditAmount)) : (bill.paymentMethod === 'credit' ? Math.floor(Math.max(0, (Number(bill.total) || 0) - (Number(bill.tenderedAmount) || 0))) : 0),
      cashierName: bill.cashierName || 'Cashier',
      debtorId: bill.debtorId || matchingDebtor?.id || null,
      debtorName: bill.debtorName || matchingDebtor?.name || null,
      debtorPhone: bill.debtorPhone || matchingDebtor?.phone || null
    };

    setCart(cartItems);
    setSelectedDebtor(matchingDebtor);
    editingBillRef.current = editObj;
    setEditingBill(editObj);
    setPaymentMethod(bill.paymentMethod || 'cash');

    // Close all search & detail modals so user lands on main screen with items in Cart
    setBillDetailModal(false);
    setBillSearchModal(false);
    setIsSuccessModal(false);
    setEditBillModal(false);
  };

  const handleCancelEditBill = () => {
    editingBillRef.current = null;
    setEditingBill(null);
    setSelectedDebtor(null);
    setCart([]);
    setCustomerName('');
    setPaymentMethod('cash');
    setTenderedAmount('');
  };

  const handleUpdateBill = async (printAfter = true, billToUpdate = null) => {
    const targetBill = billToUpdate || editingBillRef.current || editingBill;
    if (!targetBill) return;
    if (cart.length === 0) {
      alert('Bill එකේ අවම වශයෙන් item 1ක් තිබිය යුතුය.');
      return;
    }

    setActionLoading(true);
    try {
      const originalItems = targetBill.originalItems || [];
      const isCreditMode = paymentMethod === 'credit';
      const finalDebtor = isCreditMode ? (selectedDebtor || (targetBill.debtorId ? debtors.find(d => d.id === targetBill.debtorId) : null) || getDefaultDebtor(debtors)) : null;

      const upfrontPayment = isCreditMode ? (parseFloat(tenderedAmount) || 0) : 0;

      const updatedCartItems = cart.map(item => {
        const mPrice = item.markedPrice ? Number(item.markedPrice) : Number(item.sellPrice);
        const cPrice = item.cashPrice !== undefined ? Number(item.cashPrice) : Number(item.sellPrice);
        const effectivePrice = (isCreditMode && mPrice > cPrice) ? mPrice : cPrice;
        const invCost = items.find(it => it.id === item.id)?.purchasePrice;
        const purchasePrice = Number(item.purchasePrice !== undefined ? item.purchasePrice : (invCost || 0));
        return {
          id: item.id,
          itemNo: item.itemNo || null,
          name: item.name,
          purchasePrice: isNaN(purchasePrice) ? 0 : purchasePrice,
          markedPrice: mPrice,
          cashPrice: cPrice,
          sellPrice: effectivePrice,
          quantity: Number(item.quantity),
          subtotal: effectivePrice * Number(item.quantity)
        };
      });

      const newTotal = updatedCartItems.reduce((sum, item) => sum + item.subtotal, 0);
      const oldTotal = Number(targetBill.originalTotal) || 0;
      const totalDiff = newTotal - oldTotal;

      const rawNewCredit = Math.max(0, newTotal - upfrontPayment);
      const newCreditAmount = isCreditMode ? Math.floor(rawNewCredit) : 0;
      const oldCreditAmount = targetBill.originalPaymentMethod === 'credit'
        ? (targetBill.originalCreditAmount !== undefined ? Math.floor(Number(targetBill.originalCreditAmount)) : Math.floor(Math.max(0, oldTotal - (Number(targetBill.originalTenderedAmount) || 0))))
        : 0;
      const oldDebtorId = targetBill.debtorId;

      const batch = writeBatch(db);

      // 1. Stock Adjustments in batch (only for real inventory items that exist)
      for (const origItem of originalItems) {
        if (!origItem.id || origItem.isCustom || origItem.isReload) continue;
        if (String(origItem.id).startsWith('custom_') || String(origItem.id).startsWith('EDIT_ITEM_')) continue;
        if (!items.some(it => it.id === origItem.id)) continue;

        const currentItem = updatedCartItems.find(ci => ci.id === origItem.id);
        const origQty = parseFloat(origItem.quantity) || 0;
        const newQty = currentItem ? (parseFloat(currentItem.quantity) || 0) : 0;
        const qtyDiff = origQty - newQty; // positive = quantity reduced -> add back to stock

        if (qtyDiff !== 0) {
          const itemRef = doc(db, 'items', origItem.id);
          batch.update(itemRef, { stock: increment(qtyDiff) });
        }
      }

      // Handle brand new items added to cart during edit
      for (const newItem of updatedCartItems) {
        if (!newItem.id || newItem.isCustom || newItem.isReload) continue;
        if (String(newItem.id).startsWith('custom_') || String(newItem.id).startsWith('EDIT_ITEM_')) continue;
        if (!items.some(it => it.id === newItem.id)) continue;

        const wasInOrig = originalItems.find(oi => oi.id === newItem.id);
        if (!wasInOrig) {
          const itemRef = doc(db, 'items', newItem.id);
          batch.update(itemRef, { stock: increment(-parseFloat(newItem.quantity)) });
        }
      }

      // 2. Debtor balance adjustments in Firestore
      if (oldCreditAmount > 0 && oldDebtorId) {
        if (!isCreditMode || (finalDebtor && finalDebtor.id !== oldDebtorId)) {
          // Bill was credit, but now switched away from credit OR assigned to a different debtor:
          // Remove old credit amount from old debtor
          const oldDebtorRef = doc(db, 'debtors', oldDebtorId);
          batch.set(oldDebtorRef, { totalOwed: increment(-oldCreditAmount) }, { merge: true });
        }
      }

      if (isCreditMode && finalDebtor) {
        if (oldDebtorId && finalDebtor.id === oldDebtorId) {
          // Same debtor, adjust difference
          const creditDiff = newCreditAmount - oldCreditAmount;
          if (Math.abs(creditDiff) > 0.001) {
            const debtorRef = doc(db, 'debtors', finalDebtor.id);
            batch.set(debtorRef, { 
              totalOwed: increment(creditDiff),
              lastCreditDate: serverTimestamp(),
              updatedAt: serverTimestamp()
            }, { merge: true });
          }
        } else {
          // Different debtor (or previously not credit): add new credit amount
          if (newCreditAmount > 0) {
            const debtorRef = doc(db, 'debtors', finalDebtor.id);
            batch.set(debtorRef, { 
              totalOwed: increment(newCreditAmount),
              lastCreditDate: serverTimestamp(),
              updatedAt: serverTimestamp()
            }, { merge: true });
          }
        }
      }

      const effectiveCustomerName = customerName.trim() || ((isCreditMode && finalDebtor) ? finalDebtor.name : null);

      // 3. Update Transaction document in batch (strictly preserving targetBill.id & targetBill.billNumber)
      const txnRef = doc(db, 'transactions', targetBill.id);
      batch.update(txnRef, {
        items: updatedCartItems,
        total: newTotal,
        paymentMethod,
        tenderedAmount: parseFloat(tenderedAmount) || (paymentMethod === 'cash' ? newTotal : upfrontPayment),
        paidAmount: paymentMethod === 'cash' ? newTotal : upfrontPayment,
        creditAmount: isCreditMode ? newCreditAmount : 0,
        customerName: effectiveCustomerName,
        debtorId: (isCreditMode && finalDebtor) ? finalDebtor.id : null,
        debtorNo: (isCreditMode && finalDebtor) ? (finalDebtor.debtorNo ?? null) : null,
        debtorName: (isCreditMode && finalDebtor) ? finalDebtor.name : null,
        debtorPhone: (isCreditMode && finalDebtor) ? (finalDebtor.phone || null) : null,
        editedAt: serverTimestamp()
      });

      // Commit batch
      await safeCommit(batch.commit());

      // 4. Cash Session Adjustment in background
      if (paymentMethod === 'cash' && Math.abs(totalDiff) > 0.001) {
        (async () => {
          try {
            const qSession = query(collection(db, 'cashSessions'), where('status', '==', 'open'));
            const sessionSnap = await getDocs(qSession);
            if (!sessionSnap.empty) {
              const openDoc = sessionSnap.docs[0];
              const existingEntries = openDoc.data().entries || [];
              const billNoFormatted = String(targetBill.billNumber).padStart(6, '0');
              const adjustEntry = {
                type: totalDiff > 0 ? 'in' : 'out',
                isSale: true,
                isAdjustment: true,
                amount: Math.abs(totalDiff),
                note: `Bill #${billNoFormatted} Edit Adjustment`,
                billNumber: targetBill.billNumber,
                time: getNow().toISOString()
              };
              await updateDoc(doc(db, 'cashSessions', openDoc.id), {
                entries: [...existingEntries, adjustEntry]
              });
            }
          } catch (csErr) {
            console.warn('Could not sync cash session adjustment:', csErr);
          }
        })();
      }

      const billData = {
        billNumber: targetBill.billNumber,
        items: updatedCartItems,
        total: newTotal,
        paymentMethod,
        tenderedAmount: parseFloat(tenderedAmount) || (paymentMethod === 'cash' ? newTotal : upfrontPayment),
        paidAmount: paymentMethod === 'cash' ? newTotal : upfrontPayment,
        creditAmount: isCreditMode ? newCreditAmount : 0,
        cashierName: targetBill.cashierName || userData?.name || 'Cashier',
        customerName: effectiveCustomerName,
        debtorName: isCreditMode ? finalDebtor?.name : null,
        debtorNo: isCreditMode ? (finalDebtor?.debtorNo ?? null) : null,
        date: getNow()
      };

      if (printAfter) {
        generateBillPDF(billData);
      }

      alert(`Bill #${String(targetBill.billNumber).padStart(6, '0')} සාර්ථකව Update කර Print කරන ලදී!`);

      // Update in-memory stock
      setItems(prevItems => prevItems.map(it => {
        const origItem = originalItems.find(oi => oi.id === it.id);
        const currentItem = updatedCartItems.find(ci => ci.id === it.id);
        const origQty = origItem ? (parseFloat(origItem.quantity) || 0) : 0;
        const newQty = currentItem ? (parseFloat(currentItem.quantity) || 0) : 0;
        const diff = origQty - newQty;
        if (diff !== 0) {
          return { ...it, stock: (parseFloat(it.stock) || 0) + diff };
        }
        return it;
      }));

      // Update in-memory debtor totals
      setDebtors(prev => prev.map(d => {
        let currentOwed = Number(d.totalOwed) || 0;
        if (oldDebtorId && d.id === oldDebtorId) {
          if (!isCreditMode || (finalDebtor && finalDebtor.id !== oldDebtorId)) {
            currentOwed -= oldCreditAmount;
          } else {
            currentOwed += (newCreditAmount - oldCreditAmount);
          }
        } else if (isCreditMode && finalDebtor && d.id === finalDebtor.id) {
          currentOwed += newCreditAmount;
        }
        return { ...d, totalOwed: Math.max(0, currentOwed) };
      }));

      editingBillRef.current = null;
      setEditingBill(null);
      setSelectedDebtor(null);
      setCart([]);
      setCheckoutModal(false);
      setPreviewModal(false);
    } catch (err) {
      console.error('Update bill error:', err);
      alert('Bill update කිරීම අසාර්ථකයි: ' + err.message);
    } finally {
      setActionLoading(false);
    }
  };


  const handleViewBill = (bill) => {
    setSelectedBill(bill);
    setBillDetailModal(true);
  };

  const handleReprintBill = (bill) => {
    let tendered = 0;
    if (bill.tenderedAmount !== undefined && bill.tenderedAmount !== null && Number(bill.tenderedAmount) > 0) {
      tendered = Number(bill.tenderedAmount);
    } else if (bill.paymentMethod === 'cash') {
      tendered = Number(bill.total) || 0;
    }

    const billData = {
      billNumber: bill.billNumber,
      items: bill.items,
      total: Number(bill.total) || 0,
      paymentMethod: bill.paymentMethod || 'cash',
      tenderedAmount: tendered,
      cashierName: bill.cashierName || 'N/A',
      customerName: bill.customerName || null,
      debtorName: bill.debtorName || null,
      date: toDateObject(bill.timestamp || bill.date) || getNow()
    };
    generateBillPDF(billData);
  };

  return (
    <div className="sales-page fade-in">
      <div className="sales-container">
        {/* Left Side: Items Selection */}
        <div className="sales-left">
          <div className="page-header sales-page-header mb-2">
            <h1 className="page-title gradient-text">{t('sales.title')}</h1>
            <div className="sales-quick-actions">
              <button
                type="button"
                className="sales-action-pill custom-item"
                onClick={handleOpenQuickCustomItem}
                title="නොමැති භාණ්ඩයක් එකතු කරන්න (.)"
              >
                <FiEdit3 className="pill-icon" />
                <span>නොමැති භාණ්ඩ</span>
                <kbd className="pill-kbd">.</kbd>
              </button>
              <button
                type="button"
                className="sales-action-pill bag"
                onClick={handleOpenBagModal}
                title="බෑග් එකේ මිල ගසා cart එකට add කරන්න [0]"
              >
                <span className="pill-emoji">🛍️</span>
                <span>බෑග්</span>
                <kbd className="pill-kbd">0</kbd>
              </button>
              <button
                type="button"
                className="sales-action-pill reload"
                onClick={handleOpenReloadModal}
                title={t('reload.title')}
              >
                <FiZap className="pill-icon" />
                <span>{t('reload.quickReload')}</span>
              </button>
              <button
                type="button"
                className="sales-action-pill bill-search"
                onClick={() => {
                  setBillSearchModal(true);
                  handleBillSearch('l');
                }}
                title={t('sales.searchBill')}
              >
                <FiFileText className="pill-icon" />
                <span>{t('sales.searchBill')}</span>
              </button>
            </div>
          </div>

          <div className="search-section glass-card">
            <div className="search-box">
              <FiSearch className="search-icon" />
              <input
                ref={barcodeInputRef}
                type="text"
                placeholder="නම, බාර්කෝඩ් හෝ අංකය (#) සොයන්න..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                className="search-input"
                autoFocus
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  title="සෙවුම හිස් කරන්න"
                  style={{
                    background: 'rgba(148, 163, 184, 0.2)',
                    border: 'none',
                    borderRadius: '50%',
                    width: '28px',
                    height: '28px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    color: 'var(--text-primary)',
                    flexShrink: 0
                  }}
                >
                  <FiX size={15} />
                </button>
              )}
              <button className="scan-btn" title="Scan Barcode"><FiMaximize /></button>
            </div>

            {search && (
              <div className="search-results">
                {filteredItems.length > 0 ? (
                  filteredItems.map(item => (
                    <div key={item.id} className="search-result-item" onClick={() => addToCart(item)}>
                      <div className="result-img">
                        {item.imageUrl ? <img src={item.imageUrl} alt={item.name} /> : <FiSearch />}
                      </div>
                      <div className="result-info">
                        <span className="result-name">{item.name}</span>
                        <span className="result-stock">{item.stock} in stock</span>
                      </div>
                      <div className="result-price">
                        Rs. {item.sellPrice.toFixed(2)}
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="no-results">No items found.</div>
                )}
              </div>
            )}
          </div>

          <div className="quick-categories mt-2">
            <div className="category-chips">
              <button
                className={`cat-chip fav-chip ${selectedCategory === 'favorites' ? 'active' : ''}`}
                onClick={() => {
                  setSearch('');
                  setSelectedCategory(selectedCategory === 'favorites' ? '' : 'favorites');
                }}
              >
                <FiStar style={{ color: selectedCategory === 'favorites' ? '#ffffff' : '#f59e0b', fontSize: '14px' }} />
                <span>{t('sales.favorites')}</span>
                <span className="fav-count-badge">
                  {favoriteCount}
                </span>
              </button>
              {['වී කෙටීම', 'පොල් කෙටීම', 'සහල්', 'පොල්තෙල්', 'හාඩ්වයාර්', 'බිස්කට්', 'සබන්', 'කුළුබඩු', 'ඉලෙක්ට්රනික බඩු', 'වෙනත් භාණ්ඩ'].map(cat => (
                <button
                  key={cat}
                  className={`cat-chip ${selectedCategory === cat && !search ? 'active' : ''}`}
                  onClick={() => {
                    if (cat === 'වී කෙටීම') {
                      handleOpenMillingModal('wee');
                    } else if (cat === 'පොල් කෙටීම') {
                      handleOpenMillingModal('pol');
                    } else {
                      setSearch('');
                      setSelectedCategory(selectedCategory === cat ? '' : cat);
                    }
                  }}
                >
                  {cat === 'වී කෙටීම' ? '🌾 වී කෙටීම [*]' : cat === 'පොල් කෙටීම' ? '🥥 පොල් කෙටීම [/]' : cat}
                </button>
              ))}
            </div>
          </div>

          <div className="items-grid mt-3">
            {gridDisplayItems.length > 0 ? (
              (selectedCategory === 'favorites' ? gridDisplayItems : gridDisplayItems.slice(0, 36)).map(item => {
                const isFav = favoriteItemIds.includes(item.id) || item.isFavorite;
                const stockNum = Number(item.stock ?? 0);
                const isOutOfStock = !item.isCustom && !item.isReload && !item.isMilling && stockNum <= 0;
                return (
                  <div
                    key={item.id}
                    className={`pos-item-card glass-card ${isFav ? 'favorite-active' : ''} ${isOutOfStock ? 'out-of-stock' : ''}`}
                    onClick={() => addToCart(item)}
                  >
                    {item.itemNo && (
                      <span className="pos-item-no-badge">#{item.itemNo}</span>
                    )}
                    <button
                      type="button"
                      className={`favorite-star-btn ${isFav ? 'active' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFavorite(item);
                      }}
                      title={isFav ? "Remove from favorites" : "Add to favorites"}
                    >
                      <FiStar />
                    </button>
                    <div className="pos-item-img">
                      {item.imageUrl ? <img src={item.imageUrl} alt={item.name} /> : <FiPackage className="pos-item-placeholder-icon" />}
                      {isOutOfStock && <span className="pos-out-badge">ඉවරයි</span>}
                    </div>
                    <div className="pos-item-info">
                      <span className="pos-item-name" title={item.name}>{item.name}</span>
                      <div className="pos-item-bottom">
                        <span className="pos-item-price">Rs. {Number(item.sellPrice || 0).toFixed(2)}</span>
                      </div>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="empty-items-grid" style={{ gridColumn: '1 / -1', padding: '2rem', textAlign: 'center', color: 'var(--text-muted)' }}>
                {selectedCategory === 'favorites' ? (
                  <div>
                    <FiStar style={{ fontSize: '2rem', color: '#f59e0b', marginBottom: '0.5rem' }} />
                    <p style={{ fontWeight: 600, color: 'var(--text-primary)' }}>ප්‍රියතම ලැයිස්තුව හිස්ය / No favorite items yet.</p>
                    <small style={{ opacity: 0.8 }}>ඕනෑම භාණ්ඩයක ⭐ තරුව ක්ලික් කර එය ප්‍රියතම ලැයිස්තුවට එක් කරගන්න!</small>
                  </div>
                ) : (
                  <div>
                    <p style={{ fontWeight: 700, color: 'var(--text-primary)', marginBottom: '4px' }}>
                      {selectedCategory ? `"${selectedCategory}" කාණ්ඩයේ භාණ්ඩ නොමැත` : 'No items found.'}
                    </p>
                    <small style={{ opacity: 0.8 }}>වෙනත් කාණ්ඩයක් තෝරන්න හෝ සියලුම භාණ්ඩ බලන්න</small>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right Side: Cart */}
        <div className="sales-right glass-card">
          {editingBill && (
            <div style={{
              background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
              border: '2px solid #f59e0b',
              borderRadius: '12px',
              padding: '10px 14px',
              margin: '0.75rem 1rem 0.25rem 1rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              color: '#92400e',
              boxShadow: '0 4px 12px rgba(245,158,11,0.2)'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: '700', fontSize: '0.9rem' }}>
                  <FiEdit3 style={{ fontSize: '1.2rem', color: '#d97706' }} />
                  <span>Editing Bill #{String(editingBill.billNumber).padStart(6, '0')}</span>
                </div>
                <button
                  type="button"
                  onClick={handleCancelEditBill}
                  style={{
                    background: '#ef4444',
                    color: '#fff',
                    border: 'none',
                    borderRadius: '6px',
                    padding: '4px 10px',
                    fontSize: '0.75rem',
                    fontWeight: '700',
                    cursor: 'pointer'
                  }}
                >
                  Cancel Edit
                </button>
              </div>

              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                background: 'rgba(255, 255, 255, 0.85)',
                padding: '6px 10px',
                borderRadius: '8px',
                fontSize: '0.82rem',
                border: '1px solid #fcd34d',
                gap: '8px',
                flexWrap: 'wrap'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: '700', color: '#78350f' }}>ගෙවීම්: </span>
                  <div style={{ display: 'inline-flex', borderRadius: '6px', overflow: 'hidden', border: '1px solid #d1d5db' }}>
                    <button
                      type="button"
                      onClick={() => {
                        setPaymentMethod('cash');
                        if (!tenderedAmount || parseFloat(tenderedAmount) <= 0) {
                          setTenderedAmount(String(subtotal));
                        }
                      }}
                      style={{
                        background: paymentMethod === 'cash' ? '#16a34a' : '#fff',
                        color: paymentMethod === 'cash' ? '#fff' : '#374151',
                        border: 'none',
                        padding: '4px 8px',
                        fontSize: '0.75rem',
                        fontWeight: '700',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '3px'
                      }}
                      title="මුදලින් ගෙවීමක් ලෙස වෙනස් කරන්න (භාණ්ඩ වල අඩු කළ මුදල් මිල අදාළ වේ)"
                    >
                      <FiDollarSign /> මුදලින් (Cash)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPaymentMethod('credit');
                        if (!selectedDebtor) {
                          setCheckoutModal(true);
                        }
                      }}
                      style={{
                        background: paymentMethod === 'credit' ? '#d97706' : '#fff',
                        color: paymentMethod === 'credit' ? '#fff' : '#374151',
                        border: 'none',
                        borderLeft: '1px solid #d1d5db',
                        padding: '4px 8px',
                        fontSize: '0.75rem',
                        fontWeight: '700',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '3px'
                      }}
                      title="ණය ගෙවීමක් ලෙස වෙනස් කරන්න (MRP / ලකුණු කළ මිල අදාළ වේ)"
                    >
                      <FiCreditCard /> ණය (Credit)
                    </button>
                  </div>
                  {paymentMethod === 'credit' && selectedDebtor && (
                    <span style={{ fontWeight: '700', color: '#d97706', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                      #{selectedDebtor.debtorNo || '-'} {selectedDebtor.name}
                      {debtorRiskMap[selectedDebtor.id]?.riskLevel === 'high' && (
                        <span className="sales-risk-pill level-high" title={debtorRiskMap[selectedDebtor.id].summaryText}>
                          🔴 High Risk
                        </span>
                      )}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setCheckoutModal(true)}
                  style={{
                    background: '#f59e0b',
                    color: '#fff',
                    border: 'none',
                    borderRadius: '6px',
                    padding: '4px 8px',
                    fontSize: '0.75rem',
                    fontWeight: '700',
                    cursor: 'pointer'
                  }}
                  title="ණයගැතියා වෙනස් කිරීමට හෝ ගෙවූ මුදල සටහන් කිරීමට"
                >
                  ණයගැතියා / වැඩිදුර
                </button>
              </div>
            </div>
          )}

          <div className="cart-header-wrap">
            <div className="cart-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h2 className="cart-title"><FiShoppingCart /> {t('sales.cart')}</h2>
                <span className="cart-count">{cart.length} {cart.length === 1 ? 'item' : 'items'}</span>
              </div>
              {cart.length > 0 && (
                <button className="clear-cart-btn" onClick={() => { if (window.confirm('Clear entire cart?')) { setCart([]); setActiveCartId(null); setCustomerName(''); } }} title="Clear Cart">
                  <FiTrash2 /> Clear
                </button>
              )}
            </div>

            <div className="cart-quick-tools">
              <button
                type="button"
                className={`cart-tool-pill customer ${customerName ? 'has-name' : ''}`}
                onClick={() => setCustomerModal(true)}
                title={customerName ? `පාරිභෝගිකයා: ${customerName} (වෙනස් කිරීමට ක්ලික් කරන්න)` : 'පාරිභෝගිකයාගේ නම ඇතුලත් කරන්න (අවශ්‍ය නම් පමණක්)'}
              >
                <FiUser style={{ fontSize: '0.95rem', flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {customerName ? customerName : 'පාරිභෝගික නම'}
                </span>
                {customerName && (
                  <span
                    onClick={(e) => {
                      e.stopPropagation();
                      setCustomerName('');
                    }}
                    title="නම ඉවත් කරන්න"
                    className="cart-tool-clear-x"
                  >
                    ✕
                  </span>
                )}
              </button>
              <button
                type="button"
                className="cart-tool-pill custom"
                onClick={handleOpenQuickCustomItem}
                title="නොමැති භාණ්ඩයක් එකතු කරන්න (.)"
              >
                <FiPlus style={{ fontSize: '0.95rem', flexShrink: 0 }} />
                <span>වෙනත්</span>
                <kbd className="pill-kbd">.</kbd>
              </button>
            </div>
          </div>

          <div className="cart-items">
            {cart.length > 0 ? (
              cart.map((item) => (
                <div
                  key={item.cartId || item.id}
                  className="cart-item"
                  onClick={() => setActiveCartId(item.cartId || item.id)}
                >
                  <div className="cart-item-info">
                    <span className="cart-item-name" style={{ fontSize: '14.5px', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {item.name}
                      {item.itemType === 'weighed' && <span className="weighed-tag" style={{ marginLeft: '4px' }}>⚖️</span>}
                      {item.isReload && <span className="reload-tag" style={{ background: 'rgba(234, 88, 12, 0.2)', color: '#ea580c', padding: '2px 6px', borderRadius: '4px', fontSize: '11px', marginLeft: '6px', fontWeight: 'bold' }}>⚡ Reload</span>}
                      {item.isCustom && <span style={{ background: 'rgba(34, 197, 94, 0.2)', color: '#22c55e', padding: '2px 6px', borderRadius: '4px', fontSize: '11px', marginLeft: '6px', fontWeight: 'bold' }}>✏️ Custom</span>}
                      {item.isMilling && <span style={{ background: 'rgba(234, 179, 8, 0.2)', color: '#eab308', padding: '2px 6px', borderRadius: '4px', fontSize: '11px', marginLeft: '6px', fontWeight: 'bold' }}>⚙️ කෙටීම</span>}
                    </span>
                    {(() => {
                      const mPrice = item.markedPrice ? Number(item.markedPrice) : Number(item.sellPrice);
                      const cPrice = item.cashPrice !== undefined ? Number(item.cashPrice) : Number(item.sellPrice);
                      const itemEffPrice = (isCreditMode && mPrice > cPrice) ? mPrice : cPrice;
                      return (
                        <div className="cart-item-price-row" style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '3px' }}>
                          <span style={{ fontWeight: 800, fontSize: '15px', color: 'var(--primary-400, #7c3aed)' }}>
                            Rs. {((Number(item.quantity) || 0) * itemEffPrice).toFixed(2)}
                          </span>
                          {item.itemType === 'weighed' || item.isMilling ? (
                            <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)', background: 'rgba(124, 58, 237, 0.08)', padding: '2px 7px', borderRadius: '6px', border: '1px solid rgba(124, 58, 237, 0.18)' }}>
                              @ Rs. {itemEffPrice.toFixed(2)}/kg
                            </span>
                          ) : Number(item.quantity) > 1 ? (
                            <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)', background: 'rgba(124, 58, 237, 0.08)', padding: '2px 7px', borderRadius: '6px', border: '1px solid rgba(124, 58, 237, 0.18)' }}>
                              @ Rs. {itemEffPrice.toFixed(2)} × {item.quantity}
                            </span>
                          ) : null}
                          {!isCreditMode && mPrice > cPrice && (
                            <span style={{ fontSize: '11px', color: '#94a3b8', textDecoration: 'line-through' }} title="MRP (සඳහන් මිල)">
                              Rs. {mPrice.toFixed(2)}
                            </span>
                          )}
                          {isCreditMode && mPrice > cPrice && (
                            <span style={{ fontSize: '10.5px', color: '#d97706', background: 'rgba(245, 158, 11, 0.12)', padding: '1px 5px', borderRadius: '4px', fontWeight: 700 }}>
                              ණය මිල (MRP)
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                  <div className="cart-item-actions">
                    {!item.isReload && (
                      <button
                        className="edit-cart-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenEditCartItem(item);
                        }}
                        title="🏷️ මිල / Discount වෙනස් කරන්න"
                      >
                        <FiEdit3 style={{ fontSize: '13px' }} />
                        <span>මිල</span>
                      </button>
                    )}
                    {item.itemType === 'weighed' ? (
                      <div className="weight-input-inline" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={item.quantity}
                          onChange={(e) => updateWeightDirectly(item.cartId, e.target.value)}
                          className="weight-input-field"
                        />
                        <span className="weight-unit">kg</span>
                      </div>
                    ) : item.isMilling ? (
                      <div className="weight-input-inline" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="number"
                          step="1"
                          min="1"
                          value={item.quantity}
                          onChange={(e) => updateMillingWeightDirectly(item.cartId, e.target.value)}
                          className="weight-input-field"
                          style={{ width: '65px' }}
                        />
                        <span className="weight-unit">kg</span>
                      </div>
                    ) : item.isReload ? (
                      <div className="qty-controls">
                        <span>1</span>
                      </div>
                    ) : item.isCustom ? (
                      <div className="qty-controls">
                        <button onClick={(e) => {
                          e.stopPropagation();
                          updateQuantity(item.id, -1, item.cartId);
                        }}><FiMinus /></button>
                        <span>{item.quantity}</span>
                        <button onClick={(e) => {
                          e.stopPropagation();
                          updateQuantity(item.id, 1, item.cartId);
                        }}><FiPlus /></button>
                      </div>
                    ) : (
                      <div className="qty-controls">
                        <button onClick={(e) => {
                          e.stopPropagation();
                          updateQuantity(item.id, -1, item.cartId);
                        }}><FiMinus /></button>
                        <span>{item.quantity}</span>
                        <button onClick={(e) => {
                          e.stopPropagation();
                          updateQuantity(item.id, 1, item.cartId);
                        }}><FiPlus /></button>
                      </div>
                    )}
                    <button className="remove-cart-btn" onClick={(e) => {
                      e.stopPropagation();
                      removeFromCart(item.id, item.cartId, item.name);
                    }} title="Remove Item"><FiTrash2 /></button>
                  </div>
                </div>
              ))
            ) : (
              <div className="empty-cart">
                <div className="empty-cart-circle">
                  <FiShoppingCart className="empty-icon" />
                </div>
                <p className="empty-cart-title">{t('sales.emptyCart')}</p>
                <span className="empty-cart-hint">වම්පස ඇති භාණ්ඩයක් මත ක්ලික් කර හෝ බාර්කෝඩ් ස්කෑන් කර එක් කරන්න</span>
              </div>
            )}
          </div>

          <div className="cart-footer">
            {customerName && (
              <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '4px 10px',
                marginBottom: '8px',
                background: 'rgba(59, 130, 246, 0.08)',
                border: '1px solid rgba(59, 130, 246, 0.25)',
                borderRadius: '6px',
                fontSize: '0.8rem',
                color: '#2563eb',
                fontWeight: 600
              }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <FiUser style={{ fontSize: '0.85rem' }} /> පාරිභෝගිකයා: <strong>{customerName}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => setCustomerName('')}
                  title="නම ඉවත් කරන්න"
                  style={{
                    background: 'none',
                    border: 'none',
                    color: '#ef4444',
                    cursor: 'pointer',
                    padding: '0 4px',
                    fontSize: '0.85rem',
                    lineHeight: 1
                  }}
                >
                  <FiX />
                </button>
              </div>
            )}

            <div className="cart-summary-box">
              <div className="cart-total-row main">
                <span>{t('sales.total')}</span>
                <span className="total-amount">Rs. {subtotal.toFixed(2)}</span>
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: editingBill ? '1fr 1.5fr' : '1fr 1fr', gap: '0.5rem', marginTop: '0.75rem' }}>
              <Button
                variant="secondary"
                onClick={() => setPreviewModal(true)}
                disabled={cart.length === 0}
                icon={<FiEye />}
                fullWidth
              >
                {t('sales.preview')}
              </Button>
              {editingBill ? (
                <div style={{ display: 'flex', gap: '0.4rem', width: '100%' }}>
                  <Button
                    onClick={() => handleUpdateBill(true)}
                    disabled={cart.length === 0}
                    loading={actionLoading}
                    style={{ background: 'linear-gradient(135deg, #10b981, #059669)', color: '#fff', fontWeight: 'bold', flex: 1, padding: '0.6rem 0.4rem', fontSize: '0.85rem' }}
                    icon={<FiPrinter />}
                    title="Direct Update & Print"
                  >
                    UPDATE NOW
                  </Button>
                  <Button
                    onClick={() => setCheckoutModal(true)}
                    disabled={cart.length === 0}
                    loading={actionLoading}
                    style={{ background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#fff', fontWeight: 'bold', flex: 1.2, padding: '0.6rem 0.4rem', fontSize: '0.85rem' }}
                    icon={<FiCheckCircle />}
                    title="Open checkout to change debtor or payment method"
                  >
                    ණයගැතියා / ගෙවීම්
                  </Button>
                </div>
              ) : (
                <Button
                  onClick={() => setCheckoutModal(true)}
                  disabled={cart.length === 0}
                  className="checkout-btn"
                  icon={<FiCheckCircle />}
                  fullWidth
                >
                  {t('sales.checkout')}
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Bill Preview Modal */}
      <Modal
        isOpen={previewModal}
        onClose={() => setPreviewModal(false)}
        title={t('sales.preview') + " / Bill Preview"}
        size="md"
      >
        <div className="bill-preview-content" style={{ padding: '0.25rem' }}>
          {/* Thermal Receipt Mockup */}
          <div className="receipt-mockup" style={{
            background: '#ffffff',
            color: '#090d16',
            borderRadius: '14px',
            padding: '1.5rem',
            boxShadow: '0 10px 28px rgba(0,0,0,0.14)',
            border: '1.5px solid #cbd5e1',
            fontFamily: 'var(--font-body)'
          }}>
            <div style={{ textAlign: 'center', borderBottom: '2px dashed #94a3b8', paddingBottom: '0.85rem', marginBottom: '0.85rem' }}>
              <h2 style={{ fontSize: '1.45rem', fontWeight: '900', color: '#090d16', margin: 0 }}>{getShopInfo().name}</h2>
              <p style={{ fontSize: '0.92rem', fontWeight: '600', color: '#1e293b', margin: '4px 0 0 0' }}>{getShopInfo().address}</p>
              <p style={{ fontSize: '0.92rem', fontWeight: '600', color: '#1e293b', margin: '2px 0 0 0' }}>Tel: {getShopInfo().phone}</p>
              <div style={{ marginTop: '0.6rem', display: 'inline-block', background: '#e0e7ff', color: '#312e81', border: '1px solid #a5b4fc', fontSize: '0.85rem', fontWeight: '800', padding: '3px 12px', borderRadius: '6px' }}>
                BILL PREVIEW (DRAFT)
              </div>
            </div>

            <div style={{ fontSize: '0.92rem', fontWeight: '700', color: '#0f172a', marginBottom: '0.85rem', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
              <span>Date: {formatSriLankaDate(getNow())}</span>
              <span>Time: {formatSriLankaTime(getNow())}</span>
            </div>

            {(customerName.trim() || (paymentMethod === 'credit' && selectedDebtor)) && (
              <div style={{ fontSize: '0.94rem', color: '#090d16', marginBottom: '0.85rem', display: 'flex', justifyContent: 'space-between', borderBottom: '1.5px dashed #cbd5e1', paddingBottom: '0.5rem' }}>
                <span style={{ color: '#334155', fontWeight: '700' }}>Customer:</span>
                <span style={{ fontWeight: '800' }}>
                  {paymentMethod === 'credit' && selectedDebtor?.debtorNo ? `No. ${selectedDebtor.debtorNo} - ` : ''}
                  {customerName.trim() || selectedDebtor?.name}
                </span>
              </div>
            )}

            <table style={{ width: '100%', fontSize: '0.96rem', borderCollapse: 'collapse', marginBottom: '0.85rem' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left', color: '#0f172a', fontSize: '0.85rem', fontWeight: '800' }}>
                  <th style={{ padding: '6px 0' }}>ITEM</th>
                  <th style={{ padding: '6px 0', textAlign: 'center' }}>QTY</th>
                  <th style={{ padding: '6px 0', textAlign: 'right' }}>PRICE</th>
                  <th style={{ padding: '6px 0', textAlign: 'right' }}>TOTAL</th>
                </tr>
              </thead>
              <tbody>
                {cart.map((item, idx) => {
                  const mPrice = item.markedPrice ? Number(item.markedPrice) : Number(item.sellPrice);
                  const cPrice = item.cashPrice !== undefined ? Number(item.cashPrice) : Number(item.sellPrice);
                  const itemEffPrice = (isCreditMode && mPrice > cPrice) ? mPrice : cPrice;
                  return (
                    <tr key={idx} style={{ borderBottom: '1px solid #e2e8f0' }}>
                      <td style={{ padding: '8px 0', fontWeight: '700', color: '#090d16' }}>{item.name}</td>
                      <td style={{ padding: '8px 0', textAlign: 'center', color: '#1e293b', fontWeight: '700' }}>
                        {formatBillQty(item)}
                      </td>
                      <td style={{ padding: '8px 0', textAlign: 'right', color: '#1e293b', fontWeight: '600' }}>Rs. {itemEffPrice.toFixed(2)}</td>
                      <td style={{ padding: '8px 0', textAlign: 'right', fontWeight: '800', color: '#090d16' }}>
                        Rs. {(itemEffPrice * item.quantity).toFixed(2)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', fontSize: '0.94rem', color: '#1e293b', fontWeight: '700' }}>
              <span>වර්ග ගණන / Item Types</span>
              <span style={{ fontWeight: '800', color: '#090d16', fontSize: '1rem' }}>{cart.length}</span>
            </div>

            <div style={{ borderTop: '2px dashed #64748b', paddingTop: '0.85rem', marginTop: '0.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '1.05rem', fontWeight: '800', color: '#0f172a' }}>TOTAL AMOUNT</span>
              <span style={{ fontSize: '1.45rem', fontWeight: '900', color: '#15803d' }}>
                Rs. {subtotal.toFixed(2)}
              </span>
            </div>
          </div>

          {/* Bill Type Selector */}
          <div style={{ marginTop: '1.1rem', marginBottom: '0.5rem' }}>
            <label style={{ fontSize: '0.95rem', fontWeight: '700', color: 'var(--text-primary)', marginBottom: '0.6rem', display: 'block' }}>
              බිල්පත වර්ගය තෝරන්න / Select Bill Type:
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0.6rem' }}>
              <button
                onClick={() => setPaymentMethod('cash')}
                style={{
                  padding: '0.7rem 0.5rem',
                  borderRadius: '10px',
                  border: paymentMethod === 'cash' ? '2px solid #15803d' : '1.5px solid var(--border-color)',
                  background: paymentMethod === 'cash' ? 'linear-gradient(135deg, rgba(22,163,74,0.18), rgba(74,222,128,0.12))' : 'var(--bg-glass)',
                  color: paymentMethod === 'cash' ? '#15803d' : 'var(--text-primary)',
                  cursor: 'pointer',
                  fontWeight: paymentMethod === 'cash' ? '800' : '700',
                  fontSize: '0.94rem',
                  display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '4px',
                  transition: 'all 0.2s',
                  boxShadow: paymentMethod === 'cash' ? '0 4px 12px rgba(22,163,74,0.2)' : 'none'
                }}
              >
                <FiDollarSign style={{ fontSize: '1.25rem' }} />
                <span>{t('sales.cash')}</span>
              </button>
              <button
                onClick={() => setPaymentMethod('credit')}
                style={{
                  padding: '0.7rem 0.5rem',
                  borderRadius: '10px',
                  border: paymentMethod === 'credit' ? '2px solid #b45309' : '1.5px solid var(--border-color)',
                  background: paymentMethod === 'credit' ? 'linear-gradient(135deg, rgba(245,158,11,0.18), rgba(251,191,36,0.12))' : 'var(--bg-glass)',
                  color: paymentMethod === 'credit' ? '#b45309' : 'var(--text-primary)',
                  cursor: 'pointer',
                  fontWeight: paymentMethod === 'credit' ? '800' : '700',
                  fontSize: '0.94rem',
                  display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '4px',
                  transition: 'all 0.2s',
                  boxShadow: paymentMethod === 'credit' ? '0 4px 12px rgba(245,158,11,0.2)' : 'none'
                }}
              >
                <FiCreditCard style={{ fontSize: '1.25rem' }} />
                <span>{t('sales.credit')}</span>
              </button>
              <button
                onClick={() => setPaymentMethod('home_use')}
                style={{
                  padding: '0.7rem 0.5rem',
                  borderRadius: '10px',
                  border: paymentMethod === 'home_use' ? '2px solid #0e7490' : '1.5px solid var(--border-color)',
                  background: paymentMethod === 'home_use' ? 'linear-gradient(135deg, rgba(6,182,212,0.18), rgba(34,211,238,0.12))' : 'var(--bg-glass)',
                  color: paymentMethod === 'home_use' ? '#0e7490' : 'var(--text-primary)',
                  cursor: 'pointer',
                  fontWeight: paymentMethod === 'home_use' ? '800' : '700',
                  fontSize: '0.94rem',
                  display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '4px',
                  transition: 'all 0.2s',
                  boxShadow: paymentMethod === 'home_use' ? '0 4px 12px rgba(6,182,212,0.2)' : 'none'
                }}
              >
                <FiHome style={{ fontSize: '1.25rem' }} />
                <span>{t('sales.homeUse')}</span>
              </button>
            </div>
          </div>

          {/* Modal Actions */}
          <div className="modal-actions mt-4" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1.2fr', gap: '0.5rem' }}>
            <Button variant="secondary" onClick={() => setPreviewModal(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="secondary"
              icon={<FiPrinter />}
              onClick={() => {
                const isCredit = paymentMethod === 'credit';
                const previewBillData = {
                  billNumber: 'PREVIEW',
                  items: cart.map(i => {
                    const mPrice = i.markedPrice ? Number(i.markedPrice) : Number(i.sellPrice);
                    const effectivePrice = (isCredit && mPrice > Number(i.sellPrice)) ? mPrice : Number(i.sellPrice);
                    return {
                      ...i,
                      markedPrice: mPrice,
                      sellPrice: effectivePrice,
                      subtotal: effectivePrice * i.quantity
                    };
                  }),
                  total: subtotal,
                  paymentMethod: paymentMethod,
                  customerName: customerName.trim() || ((isCredit && selectedDebtor) ? selectedDebtor.name : null),
                  debtorName: (isCredit && selectedDebtor) ? selectedDebtor.name : null,
                  cashierName: userData?.name || 'Cashier',
                  date: getNow()
                };
                generateBillPDF(previewBillData);
              }}
            >
              මුද්‍රණය (PDF)
            </Button>
            <Button
              onClick={() => {
                setPreviewModal(false);
                setCheckoutModal(true);
              }}
              icon={<FiCheckCircle />}
            >
              {t('sales.checkout')}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Customer Name Modal */}
      <Modal
        isOpen={customerModal}
        onClose={() => setCustomerModal(false)}
        title="👤 පාරිභෝගිකයාගේ නම (Customer Name)"
        maxWidth="420px"
      >
        <div style={{ padding: '0.5rem 0' }}>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: '12px', lineHeight: '1.4' }}>
            මෙම බිල්පත සඳහා පාරිභෝගිකයාගේ නම සටහන් කිරීමට අවශ්‍ය නම් මෙහි ඇතුලත් කරන්න:
          </p>
          <div className="search-box glass" style={{ padding: '0.6rem 1rem', borderRadius: 'var(--radius-md)', display: 'flex', alignItems: 'center' }}>
            <FiUser className="search-icon" style={{ marginRight: '8px', color: '#3b82f6', fontSize: '1.1rem' }} />
            <input
              ref={customerInputRef}
              type="text"
              placeholder="උදා: සුනිල්, කමල්, Mr. Perera..."
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  setCustomerModal(false);
                }
              }}
              className="search-input"
              style={{ fontSize: '1.1rem', fontWeight: 600, backgroundColor: 'transparent', outline: 'none', border: 'none', color: 'var(--text-primary)', width: '100%' }}
            />
            {customerName && (
              <button
                type="button"
                onClick={() => setCustomerName('')}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: '4px', fontSize: '1rem' }}
                title="Clear"
              >
                <FiX />
              </button>
            )}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '1.25rem' }}>
            <Button variant="secondary" onClick={() => setCustomerModal(false)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => setCustomerModal(false)} icon={<FiCheck />}>
              හරි (Done)
            </Button>
          </div>
        </div>
      </Modal>

      {/* Checkout Modal */}
      <Modal
        isOpen={checkoutModal}
        onClose={() => setCheckoutModal(false)}
        title={editingBill ? `Edit Bill #${String(editingBill.billNumber).padStart(6, '0')} - Payment & Debtor` : t('sales.checkout')}
      >
        <div className="checkout-form">
          <div className="total-banner">
            <span>{t('sales.payableAmount')}</span>
            <h1>Rs. {subtotal.toFixed(2)}</h1>
          </div>

          <div className="payment-method-toggle">
            <button
              className={paymentMethod === 'cash' ? 'active cash-active' : ''}
              onClick={() => {
                setPaymentMethod('cash');
                if (editingBill && (!tenderedAmount || parseFloat(tenderedAmount) <= 0)) {
                  setTenderedAmount(String(subtotal));
                }
              }}
            >
              <FiDollarSign /> {t('sales.cash')}
            </button>
            <button
              className={paymentMethod === 'credit' ? 'active credit-active' : ''}
              onClick={() => setPaymentMethod('credit')}
            >
              <FiCreditCard /> {t('sales.credit')}
            </button>
            <button
              className={paymentMethod === 'home_use' ? 'active homeuse-active' : ''}
              onClick={() => setPaymentMethod('home_use')}
            >
              <FiHome /> {t('sales.homeUse')}
            </button>
          </div>

          <div className="checkout-customer-section mt-4 mb-2">
            <label className="input-label mb-2 d-block" style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
              <FiUser style={{ verticalAlign: 'middle', marginRight: '6px' }} />
              පාරිභෝගික නම (අවශ්‍ය නම් පමණක් / Customer Name)
            </label>
            <div className="search-box glass" style={{ padding: '0.5rem 1rem', borderRadius: 'var(--radius-md)', display: 'flex', alignItems: 'center' }}>
              <input
                type="text"
                placeholder="පාරිභෝගිකයාගේ නම ඇතුලත් කරන්න (අවශ්‍ය නම් පමණක්)..."
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    tenderedInputRef.current?.focus();
                    tenderedInputRef.current?.select();
                  }
                }}
                className="search-input"
                style={{ fontSize: '1rem', fontWeight: 600, backgroundColor: 'transparent', outline: 'none', border: 'none', color: 'var(--text-primary)', width: '100%' }}
              />
              {customerName && (
                <button
                  type="button"
                  onClick={() => setCustomerName('')}
                  style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: '2px 4px', fontSize: '1rem' }}
                  title="Clear"
                >
                  <FiX />
                </button>
              )}
            </div>
          </div>

          <div className="tendered-amount-section mt-4 mb-4">
            <label className="input-label mb-2 d-block">{t('sales.tenderedAmount')}</label>
            <div className="search-box glass" style={{ padding: '0.5rem 1rem', borderRadius: 'var(--radius-md)' }}>
              <FiDollarSign className="search-icon" />
              <input
                ref={tenderedInputRef}
                type="number"
                placeholder="0.00"
                value={tenderedAmount}
                onChange={(e) => setTenderedAmount(e.target.value)}
                className="search-input"
                style={{ fontSize: '1.25rem', fontWeight: 'bold', backgroundColor: 'transparent', outline: 'none', border: 'none', color: 'var(--text-primary)', width: '100%' }}
              />
            </div>

            <div style={{ marginTop: '1rem', padding: '1rem', borderRadius: 'var(--radius-md)', background: 'var(--bg-glass)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', border: '1px solid var(--border-color)' }}>
              <span className="text-secondary font-medium" style={{ fontSize: '1.05rem', fontWeight: 600 }}>{t('sales.balanceOrDue')}</span>
              <span style={{
                fontSize: '1.75rem',
                fontWeight: 800,
                color: '#dc2626'
              }}>
                Rs. {Math.abs((parseFloat(tenderedAmount) || 0) - subtotal).toFixed(2)}
              </span>
            </div>
            {paymentMethod === 'cash' && (!tenderedAmount || Math.round((parseFloat(tenderedAmount) || 0) * 100) < Math.round(subtotal * 100)) && (
              <div style={{ color: '#ef4444', fontSize: '12px', marginTop: '8px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                ⚠️ මුදලින් ගෙවීමේදී දුන් මුදල අවම වශයෙන් මුළු ගණන (Rs. {subtotal.toFixed(2)}) ට සමාන හෝ වැඩි විය යුතුය.
              </div>
            )}
          </div>

          {paymentMethod === 'credit' && (
            <div className="debtor-selection">
              <label className="input-label mb-2 d-block">{t('sales.selectDebtor')}</label>
              <div className="search-box mb-2">
                <FiSearch className="search-icon" />
                <input
                  type="text"
                  placeholder="Search by name, phone or No..."
                  value={debtorSearch}
                  onChange={(e) => setDebtorSearch(e.target.value)}
                  className="search-input"
                />
              </div>
              <div className="debtor-list-mini">
                {debtors.filter(d => {
                  const s = debtorSearch.toLowerCase().trim();
                  if (!s) return true;
                  const cleanS = s.replace('#', '').replace('no', '').trim();
                  return d.name.toLowerCase().includes(s) ||
                    d.phone.includes(s) ||
                    d.debtorNo?.toString() === cleanS ||
                    d.debtorNo?.toString().includes(cleanS);
                }).map(d => {
                  const owed = Number(d.totalOwed || 0);
                  const dr = debtorRiskMap[d.id];
                  return (
                    <div
                      key={d.id}
                      className={`debtor-mini-item ${selectedDebtor?.id === d.id ? 'selected' : ''}`}
                      onClick={() => setSelectedDebtor(d)}
                    >
                      <FiUser style={{ flexShrink: 0, fontSize: '1.15rem' }} />
                      <div className="min-info">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <span>#{d.debtorNo || '-'} {d.name}</span>
                          {dr && dr.riskLevel !== 'new' && (
                            <span className={`sales-risk-pill level-${dr.riskLevel}`}>
                              {dr.riskLevel === 'high' ? '🔴 High Risk' : dr.riskLevel === 'medium' ? '🟡 Med' : '🟢 Low'}
                              {dr.avgDaysToPay ? ` (~දින ${dr.avgDaysToPay})` : ''}
                            </span>
                          )}
                        </div>
                        {d.phone && <small>{d.phone}</small>}
                      </div>
                      <span className={`debtor-mini-owed ${owed > 0 ? 'has-debt' : 'no-debt'}`}>
                        Rs. {owed.toFixed(2)}
                      </span>
                    </div>
                  );
                })}
              </div>
              {selectedDebtor && debtorRiskMap[selectedDebtor.id] && debtorRiskMap[selectedDebtor.id].riskLevel !== 'new' && (
                <div className={`sales-risk-alert level-${debtorRiskMap[selectedDebtor.id].riskLevel}`}>
                  <span>
                    {debtorRiskMap[selectedDebtor.id].riskLevel === 'high' ? '⚠️ AI අවදානම් ඇඟවීම:' : debtorRiskMap[selectedDebtor.id].riskLevel === 'medium' ? '⚡ AI සටහන:' : '✅ AI ගෙවීම් රටාව:'}
                  </span>{' '}
                  <strong>{debtorRiskMap[selectedDebtor.id].summaryText}</strong>
                </div>
              )}
            </div>
          )}

          <div className="modal-actions mt-6">
            <Button variant="secondary" onClick={() => setCheckoutModal(false)}>{t('common.cancel')}</Button>
            <Button
              onClick={() => {
                const activeEdit = editingBillRef.current || editingBill;
                if (activeEdit) {
                  handleUpdateBill(true, activeEdit);
                } else {
                  handleCheckout();
                }
              }}
              loading={actionLoading}
              disabled={!editingBill && paymentMethod === 'cash' && (!tenderedAmount || Math.round((parseFloat(tenderedAmount) || 0) * 100) < Math.round(subtotal * 100))}
              icon={<FiCheckCircle />}
              style={editingBill ? { background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#fff', fontWeight: 'bold' } : undefined}
            >
              {editingBill ? 'UPDATE & PRINT (බිල Update කර Print කරන්න)' : t('sales.confirmSale')}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Success Modal / Receipt */}
      <Modal isOpen={isSuccessModal} onClose={() => setIsSuccessModal(false)} title={t('sales.saleSuccessful')}>
        <div className="success-content">
          <div className="success-icon-wrapper">
            <FiCheckCircle className="success-check" />
          </div>
          <h3>{t('sales.transactionComplete')}</h3>
          <p className="txn-id-text">ID: {lastTransactionId}</p>
          {lastBillNumber && (
            <div className="bill-number-badge">
              <FiHash />
              <span>Bill #{String(lastBillNumber).padStart(6, '0')}</span>
            </div>
          )}

          <div className="receipt-actions mt-6">
            <Button onClick={handlePrintReceipt} variant="secondary" icon={<FiPrinter />}>{t('sales.printReceipt')}</Button>
            {isOwner && lastBillData && (
              <Button
                variant="secondary"
                icon={<FiEdit3 />}
                onClick={() => {
                  setIsSuccessModal(false);
                  handleOpenEditBill({
                    id: lastTransactionId,
                    ...lastBillData
                  });
                }}
              >
                Edit Bill
              </Button>
            )}
            <Button onClick={() => setIsSuccessModal(false)}>{t('sales.newSale')}</Button>
          </div>
        </div>
      </Modal>

      {/* Bill Search Modal */}
      <Modal isOpen={billSearchModal} onClose={() => setBillSearchModal(false)} title={t('sales.searchBill')} size="lg">
        <div className="bill-search-content">
          <div className="bill-search-input-row">
            <div className="search-box glass-card">
              <FiHash className="search-icon" />
              <input
                type="text"
                placeholder="Bill No, Customer Name or 'L' for Latest Bills..."
                value={billSearchQuery}
                onChange={(e) => {
                  const val = e.target.value;
                  setBillSearchQuery(val);
                  if (val.trim().toLowerCase() === 'l' || val.trim() === '') {
                    handleBillSearch(val);
                  }
                }}
                onKeyPress={(e) => e.key === 'Enter' && handleBillSearch()}
                className="search-input"
                autoFocus
              />
            </div>
            <Button onClick={handleBillSearch} loading={billSearchLoading} icon={<FiSearch />}>
              {t('common.search')}
            </Button>
            {isOwner && (
              <Button
                variant="secondary"
                icon={<FiTrash2 />}
                style={{ color: 'var(--error-400)', borderColor: 'var(--error-400)' }}
                onClick={async () => {
                  const pw = prompt('Enter Owner Password to delete ALL bills:');
                  if (pw !== '723412641') {
                    if (pw !== null) alert('Incorrect password. Operation cancelled.');
                    return;
                  }
                  if (!window.confirm('⚠️ සියලුම බිල්පත් සහ ගනුදෙනු (All Bills & Transactions) ස්ථිරවම මකා දැමීමට ඔබට විශ්වාසද?')) return;
                  try {
                    let count = 0;
                    const collectionsToClear = ['transactions', 'reloads', 'millingRecords'];
                    for (const colName of collectionsToClear) {
                      const snap = await getDocs(collection(db, colName));
                      for (const document of snap.docs) {
                        await deleteDoc(doc(db, colName, document.id));
                        count++;
                      }
                    }

                    // Reset bill counter
                    const counterRef = doc(db, 'counters', 'billNumber');
                    await setDoc(counterRef, { current: 1 });

                    setBillSearchResults([]);
                    alert(`සියලුම බිල්පත් සාර්ථකව මකා දමන ලදී (${count} records deleted).`);
                  } catch (err) {
                    console.error(err);
                    alert('Failed to delete bills: ' + err.message);
                  }
                }}
              >
                Delete All
              </Button>
            )}
          </div>

          <div className="bill-results-list">
            {billSearchResults.length > 0 ? (
              billSearchResults.map(bill => (
                <div key={bill.id} className="bill-result-card glass-card">
                  <div className="bill-result-header">
                    <div className="bill-result-number">
                      <FiFileText />
                      <span>Bill #{bill.billNumber ? String(bill.billNumber).padStart(6, '0') : 'N/A'}</span>
                    </div>
                    <span className={`bill-payment-badge ${bill.paymentMethod}`}>
                      {bill.paymentMethod === 'cash' ? '💵 Cash' : '💳 Credit'}
                    </span>
                  </div>
                  <div className="bill-result-info">
                    <div className="bill-info-row">
                      <span className="bill-info-label">{t('reports.date')}:</span>
                      <span>{bill.timestamp?.toDate ? bill.timestamp.toDate().toLocaleString('en-LK', { dateStyle: 'medium', timeStyle: 'short' }) : 'N/A'}</span>
                    </div>
                    <div className="bill-info-row">
                      <span className="bill-info-label">{t('reports.items')}:</span>
                      <span>{bill.items?.length || 0} items</span>
                    </div>
                    <div className="bill-info-row">
                      <span className="bill-info-label">{t('reports.amount')}:</span>
                      <span className="bill-total-amount">Rs. {bill.total?.toFixed(2)}</span>
                    </div>
                    {(bill.customerName || bill.debtorName) && (
                      <div className="bill-info-row">
                        <span className="bill-info-label">Customer:</span>
                        <span>{bill.customerName || bill.debtorName}</span>
                      </div>
                    )}
                  </div>
                  <div className="bill-result-actions">
                    <Button variant="secondary" onClick={() => handleViewBill(bill)} icon={<FiSearch />}>
                      {t('sales.viewBill')}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setBillSearchModal(false);
                        handleOpenEditBill(bill);
                      }}
                      icon={<FiEdit3 />}
                    >
                      Edit
                    </Button>
                    <Button onClick={() => handleReprintBill(bill)} icon={<FiPrinter />}>
                      {t('sales.reprintBill')}
                    </Button>
                  </div>
                </div>
              ))
            ) : (
              billSearchQuery && !billSearchLoading && (
                <div className="no-bills-found">
                  <FiFileText className="no-bills-icon" />
                  <p>{t('sales.noBillsFound')}</p>
                </div>
              )
            )}
          </div>
        </div>
      </Modal>

      {/* Bill Detail Modal */}
      <Modal isOpen={billDetailModal} onClose={() => setBillDetailModal(false)} title={`Bill #${selectedBill?.billNumber ? String(selectedBill.billNumber).padStart(6, '0') : 'N/A'}`}>
        {selectedBill && (
          <div className="bill-detail-content">
            <div className="bill-detail-header-banner">
              <h2>Bill #{selectedBill.billNumber ? String(selectedBill.billNumber).padStart(6, '0') : 'N/A'}</h2>
              <span className="bill-detail-date">
                {selectedBill.timestamp?.toDate
                  ? selectedBill.timestamp.toDate().toLocaleString('en-LK', { dateStyle: 'long', timeStyle: 'short' })
                  : 'N/A'}
              </span>
            </div>

            <div className="bill-detail-meta">
              <div className="bill-meta-item">
                <span className="meta-label">Cashier</span>
                <span className="meta-value">{selectedBill.cashierName || 'N/A'}</span>
              </div>
              <div className="bill-meta-item">
                <span className="meta-label">Payment</span>
                <span className={`bill-payment-badge ${selectedBill.paymentMethod}`}>
                  {selectedBill.paymentMethod === 'cash' ? '💵 Cash' : '💳 Credit'}
                </span>
              </div>
              {(selectedBill.customerName || selectedBill.debtorName) && (
                <div className="bill-meta-item">
                  <span className="meta-label">Customer</span>
                  <span className="meta-value">{selectedBill.customerName || selectedBill.debtorName}</span>
                </div>
              )}
            </div>

            <div className="bill-items-table">
              <div className="bill-table-header">
                <span>No.</span>
                <span>Item</span>
                <span>Qty</span>
                <span>Price</span>
                <span>Total</span>
              </div>
              {selectedBill.items?.map((item, idx) => (
                <div key={idx} className="bill-table-row">
                  <span className="font-bold text-secondary">#{item.itemNo || '-'}</span>
                  <span className="bill-item-name">{item.name}</span>
                  <span>{formatBillQty(item)}</span>
                  <span>Rs. {item.sellPrice?.toFixed(2)}</span>
                  <span>Rs. {item.subtotal?.toFixed(2)}</span>
                </div>
              ))}
              <div className="bill-table-total">
                <span>Total</span>
                <span></span>
                <span></span>
                <span></span>
                <span className="total-amount-big">Rs. {selectedBill.total?.toFixed(2)}</span>
              </div>
              {selectedBill.paymentMethod === 'cash' && selectedBill.tenderedAmount !== undefined && (
                <>
                  <div className="bill-table-total" style={{ borderTop: '1px dashed var(--border-color)', marginTop: '4px', paddingTop: '4px', fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                    <span>ගෙවූ මුදල (Paid)</span>
                    <span></span>
                    <span></span>
                    <span></span>
                    <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>Rs. {Number(selectedBill.tenderedAmount).toFixed(2)}</span>
                  </div>
                  <div className="bill-table-total" style={{ borderTop: 'none', paddingTop: '2px', fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                    <span>ඉතිරි මුදල (Change)</span>
                    <span></span>
                    <span></span>
                    <span></span>
                    <span style={{ fontWeight: 800, color: '#16a34a' }}>
                      Rs. {Math.max(0, Number(selectedBill.tenderedAmount) - Number(selectedBill.total)).toFixed(2)}
                    </span>
                  </div>
                </>
              )}
              {selectedBill.paymentMethod === 'credit' && (
                <>
                  <div className="bill-table-total" style={{ borderTop: '1px dashed var(--border-color)', marginTop: '4px', paddingTop: '4px', fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                    <span>මුදලින් දුන් ගණන (Paid Upfront)</span>
                    <span></span>
                    <span></span>
                    <span></span>
                    <span style={{ fontWeight: 700, color: '#10b981' }}>
                      Rs. {Number(selectedBill.paidAmount !== undefined ? selectedBill.paidAmount : (selectedBill.tenderedAmount || 0)).toFixed(2)}
                    </span>
                  </div>
                  <div className="bill-table-total" style={{ borderTop: 'none', paddingTop: '2px', fontSize: '0.95rem', color: '#dc2626' }}>
                    <span>ණය මුදල (Credit Owed)</span>
                    <span></span>
                    <span></span>
                    <span></span>
                    <span style={{ fontWeight: 900, color: '#dc2626' }}>
                      Rs. {Number(selectedBill.creditAmount !== undefined ? selectedBill.creditAmount : Math.max(0, Number(selectedBill.total) - Number(selectedBill.paidAmount || selectedBill.tenderedAmount || 0))).toFixed(2)}
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="modal-actions mt-6">
              <Button variant="secondary" onClick={() => setBillDetailModal(false)}>{t('common.back')}</Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setBillDetailModal(false);
                  handleOpenEditBill(selectedBill);
                }}
                icon={<FiEdit3 />}
              >
                Edit Bill
              </Button>
              {isOwner && (
                <Button
                  variant="secondary"
                  onClick={async () => {
                    const pw = prompt('Enter Owner Password to delete this bill:');
                    if (pw !== '723412641') {
                      if (pw !== null) alert('Incorrect password. Deletion cancelled.');
                      return;
                    }
                    try {
                      setActionLoading(true);
                      const batch = writeBatch(db);

                      // 1. Re-add items back to stock (safely only for real inventory items that exist)
                      if (selectedBill.items && Array.isArray(selectedBill.items)) {
                        for (const item of selectedBill.items) {
                          const itemId = item.id;
                          if (!itemId || item.isCustom || item.isReload || item.isMilling) continue;
                          if (String(itemId).startsWith('custom_') || String(itemId).startsWith('EDIT_ITEM_')) continue;

                          const itemExists = items.some(it => it.id === itemId);
                          if (!itemExists) continue;

                          const qtyToRestore = parseFloat(item.quantity) || 0;
                          if (qtyToRestore > 0) {
                            const itemRef = doc(db, 'items', itemId);
                            batch.update(itemRef, {
                              stock: increment(qtyToRestore)
                            });
                          }
                        }
                      }

                      // 2. Debtor credit deduction if credit bill
                      const isCreditBill = selectedBill.paymentMethod === 'credit';
                      const creditToDeduct = selectedBill.creditAmount !== undefined
                        ? Math.floor(Number(selectedBill.creditAmount))
                        : (isCreditBill ? Math.floor(Math.max(0, Number(selectedBill.total || 0) - Number(selectedBill.paidAmount || selectedBill.tenderedAmount || 0))) : 0);
                      if (isCreditBill && selectedBill.debtorId && creditToDeduct > 0) {
                        const debtorRef = doc(db, 'debtors', selectedBill.debtorId);
                        batch.set(debtorRef, { totalOwed: increment(-creditToDeduct) }, { merge: true });
                      }

                      // 3. Delete transaction document
                      batch.delete(doc(db, 'transactions', selectedBill.id));
                      await safeCommit(batch.commit());

                      // Also update in-memory debtor list
                      if (isCreditBill && selectedBill.debtorId && creditToDeduct > 0) {
                        setDebtors(prev => prev.map(d => d.id === selectedBill.debtorId ? { ...d, totalOwed: Math.max(0, (Number(d.totalOwed) || 0) - creditToDeduct) } : d));
                      }

                      // 4. Also delete associated millingRecords and reloads
                      if (selectedBill.billNumber) {
                        try {
                          const qMilling = query(collection(db, 'millingRecords'), where('billNumber', '==', selectedBill.billNumber));
                          const mSnap = await getDocs(qMilling);
                          for (const mDoc of mSnap.docs) {
                            await deleteDoc(doc(db, 'millingRecords', mDoc.id));
                          }

                          const qReload = query(collection(db, 'reloads'), where('billNumber', '==', selectedBill.billNumber));
                          const rSnap = await getDocs(qReload);
                          for (const rDoc of rSnap.docs) {
                            await deleteDoc(doc(db, 'reloads', rDoc.id));
                          }
                        } catch (cleanErr) {
                          console.warn('Sub-records cleanup warning:', cleanErr);
                        }
                      }

                      // 5. Update in-memory stock state immediately
                      if (selectedBill.items && Array.isArray(selectedBill.items)) {
                        setItems(prevItems => prevItems.map(it => {
                          const billItem = selectedBill.items.find(bi => bi.id === it.id);
                          if (billItem && !billItem.isCustom && !billItem.isReload && !billItem.isMilling && !String(billItem.id).startsWith('custom_') && !String(billItem.id).startsWith('EDIT_ITEM_')) {
                            const qty = parseFloat(billItem.quantity) || 0;
                            return { ...it, stock: (parseFloat(it.stock) || 0) + qty };
                          }
                          return it;
                        }));
                      }

                      setBillDetailModal(false);
                      setBillSearchResults(prev => prev.filter(b => b.id !== selectedBill.id));
                      setSelectedBill(null);
                      alert('බිල්පත සාර්ථකව මකා දැමූ අතර භාණ්ඩ නැවත Stock එකට එකතු විය (Bill deleted & stock restored).');
                    } catch (err) {
                      console.error('Batch delete error:', err);
                      // Fallback: If stock update failed due to non-existent document, delete transaction directly!
                      try {
                        await deleteDoc(doc(db, 'transactions', selectedBill.id));
                        setBillDetailModal(false);
                        setBillSearchResults(prev => prev.filter(b => b.id !== selectedBill.id));
                        setSelectedBill(null);
                        alert('බිල්පත සාර්ථකව මකා දමන ලදී (Bill deleted successfully).');
                      } catch (fbErr) {
                        alert('Failed to delete bill: ' + fbErr.message);
                      }
                    } finally {
                      setActionLoading(false);
                    }
                  }}
                  icon={<FiTrash2 />}
                  style={{ color: 'var(--error-400)', borderColor: 'var(--error-400)' }}
                >
                  Delete Bill
                </Button>
              )}
              <Button onClick={() => handleReprintBill(selectedBill)} icon={<FiPrinter />}>{t('sales.reprintBill')}</Button>
            </div>
          </div>
        )}
      </Modal>



      {/* Weight Entry Modal for Weighed Items */}
      <Modal isOpen={weightModal} onClose={handleCloseWeightModal} title="⚖️ බර හෝ මුදල ඇතුලත් කරන්න / Enter Weight or Amount">
        {weightItem && (
          <div className="weight-entry-content">
            <div className="weight-item-banner">
              <h3>{weightItem.name}</h3>
              <div className="weight-banner-rates">
                <span className="weight-price-per-kg">Rs. {weightItem.sellPrice.toFixed(2)} / kg</span>
                <span className="weight-price-per-100g">(Rs. {(weightItem.sellPrice / 10).toFixed(2)} / 100g)</span>
              </div>
              <span className="weight-stock-info">📦 {weightItem.stock} kg available in stock</span>
            </div>

            {/* Mode Switch Tabs: By Price vs By Weight */}
            <div className="weight-mode-tabs">
              <button
                type="button"
                className={`weight-mode-tab ${weightMode === 'price' ? 'active' : ''}`}
                onClick={() => {
                  setWeightMode('price');
                  setTimeout(() => {
                    weightPriceInputRef.current?.focus();
                    weightPriceInputRef.current?.select();
                  }, 50);
                }}
              >
                💵 මුදල අනුව (By Price - Rs.)
              </button>
              <button
                type="button"
                className={`weight-mode-tab ${weightMode === 'weight' ? 'active' : ''}`}
                onClick={() => {
                  setWeightMode('weight');
                  setTimeout(() => {
                    if (weightUnit === 'g') {
                      weightGramsInputRef.current?.focus();
                      weightGramsInputRef.current?.select();
                    } else {
                      weightInputRef.current?.focus();
                      weightInputRef.current?.select();
                    }
                  }, 50);
                }}
              >
                ⚖️ බර අනුව (By Weight - kg / g)
              </button>
            </div>

            {/* MODE 1: BY TARGET PRICE (මිල අනුව) */}
            {weightMode === 'price' && (
              <div className="weight-input-group">
                <label className="input-label">අවශ්‍ය මුළු මුදල (Target Amount in Rs.)</label>
                <div className="weight-input-row">
                  <span className="weight-prefix-label">Rs.</span>
                  <input
                    ref={weightPriceInputRef}
                    type="number"
                    step="1"
                    min="1"
                    value={weightPrice}
                    onChange={(e) => handleWeightPriceChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addWeighedToCart();
                      } else if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        setWeightMode('weight');
                      } else if (e.key === 'k' || e.key === 'K') {
                        e.preventDefault();
                        setWeightMode('weight');
                        setWeightUnit('kg');
                        setTimeout(() => {
                          weightInputRef.current?.focus();
                          weightInputRef.current?.select();
                        }, 50);
                      } else if (e.key === 'g' || e.key === 'G') {
                        e.preventDefault();
                        setWeightMode('weight');
                        setWeightUnit('g');
                        setTimeout(() => {
                          weightGramsInputRef.current?.focus();
                          weightGramsInputRef.current?.select();
                        }, 50);
                      }
                    }}
                    className="weight-number-input weight-price-input"
                    placeholder="0.00"
                    autoFocus
                  />
                </div>

                {/* Auto Calculated Live Result */}
                {weightPrice && parseFloat(weightPrice) > 0 && (
                  <div className="weight-auto-calc-card">
                    <div className="weight-auto-calc-header">
                      <span>✨ ස්වයංක්‍රීයව ගණනය වූ බර:</span>
                      <strong>{weightValue} kg ({weightGrams} g)</strong>
                    </div>
                    <div className="weight-auto-calc-formula">
                      Rs. {Number(weightPrice).toFixed(2)} ÷ Rs. {weightItem.sellPrice.toFixed(2)}/kg = {weightValue} kg
                    </div>
                  </div>
                )}

                {/* Quick Price Preset Buttons */}
                <div className="weight-quick-section">
                  <span className="weight-quick-title">Quick Amounts (රුපියල්):</span>
                  <div className="weight-quick-btns">
                    {[50, 100, 150, 200, 250, 500, 1000, 2000].map(amt => (
                      <button
                        key={amt}
                        type="button"
                        className={`weight-quick-btn ${parseFloat(weightPrice) === amt ? 'active' : ''}`}
                        onClick={() => {
                          handleWeightPriceChange(String(amt));
                          weightPriceInputRef.current?.focus();
                        }}
                      >
                        Rs. {amt}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* MODE 2: BY WEIGHT (බර අනුව - kg හෝ ග්‍රෑම්) */}
            {weightMode === 'weight' && (
              <div className="weight-input-group">
                <div className="weight-unit-toggle-row">
                  <label className="input-label">බර ඇතුලත් කරන්න (Enter Weight)</label>
                  <div className="weight-unit-toggle">
                    <button
                      type="button"
                      className={`unit-toggle-btn ${weightUnit === 'kg' ? 'active' : ''}`}
                      onClick={() => {
                        setWeightUnit('kg');
                        setTimeout(() => {
                          weightInputRef.current?.focus();
                          weightInputRef.current?.select();
                        }, 50);
                      }}
                    >
                      Kilograms (kg) <span style={{ opacity: 0.8, fontSize: '10px' }}>[K]</span>
                    </button>
                    <button
                      type="button"
                      className={`unit-toggle-btn ${weightUnit === 'g' ? 'active' : ''}`}
                      onClick={() => {
                        setWeightUnit('g');
                        setTimeout(() => {
                          weightGramsInputRef.current?.focus();
                          weightGramsInputRef.current?.select();
                        }, 50);
                      }}
                    >
                      Grams (g) <span style={{ opacity: 0.8, fontSize: '10px' }}>[G]</span>
                    </button>
                  </div>
                </div>

                {weightUnit === 'kg' ? (
                  <div className="weight-input-row">
                    <input
                      ref={weightInputRef}
                      type="number"
                      step="0.001"
                      min="0.001"
                      max={weightItem.stock}
                      value={weightValue}
                      onChange={(e) => handleWeightKgChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addWeighedToCart();
                        } else if (e.key === 'ArrowLeft') {
                          e.preventDefault();
                          setWeightMode('price');
                        } else if (e.key === 'g' || e.key === 'G') {
                          e.preventDefault();
                          setWeightUnit('g');
                          setTimeout(() => {
                            weightGramsInputRef.current?.focus();
                            weightGramsInputRef.current?.select();
                          }, 50);
                        }
                      }}
                      className="weight-number-input"
                      placeholder="0.000"
                      autoFocus
                    />
                    <span className="weight-kg-label">kg</span>
                  </div>
                ) : (
                  <div className="weight-input-row">
                    <input
                      ref={weightGramsInputRef}
                      type="number"
                      step="10"
                      min="1"
                      value={weightGrams}
                      onChange={(e) => handleWeightGramsChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addWeighedToCart();
                        } else if (e.key === 'ArrowLeft') {
                          e.preventDefault();
                          setWeightMode('price');
                        } else if (e.key === 'k' || e.key === 'K') {
                          e.preventDefault();
                          setWeightUnit('kg');
                          setTimeout(() => {
                            weightInputRef.current?.focus();
                            weightInputRef.current?.select();
                          }, 50);
                        }
                      }}
                      className="weight-number-input"
                      placeholder="0"
                      autoFocus
                    />
                    <span className="weight-kg-label">g</span>
                  </div>
                )}

                {/* Conversion Hint */}
                {weightValue && parseFloat(weightValue) > 0 && (
                  <div className="weight-conversion-badge">
                    {weightUnit === 'kg' 
                      ? `= ${weightGrams || Math.round(parseFloat(weightValue) * 1000)} g (ග්‍රෑම්)`
                      : `= ${weightValue} kg (කිලෝග්‍රෑම්)`}
                  </div>
                )}

                {/* Quick Weight Preset Buttons */}
                <div className="weight-quick-section">
                  <span className="weight-quick-title">Quick Weights (ප්‍රමාණ):</span>
                  <div className="weight-quick-btns">
                    {[
                      { label: '50 g', kg: 0.05 },
                      { label: '100 g', kg: 0.1 },
                      { label: '250 g', kg: 0.25 },
                      { label: '500 g', kg: 0.5 },
                      { label: '750 g', kg: 0.75 },
                      { label: '1 kg', kg: 1 },
                      { label: '1.5 kg', kg: 1.5 },
                      { label: '2 kg', kg: 2 },
                      { label: '5 kg', kg: 5 },
                      { label: '10 kg', kg: 10 },
                      { label: '25 kg', kg: 25 },
                      { label: '50 kg', kg: 50 }
                    ].map(w => (
                      <button
                        key={w.label}
                        type="button"
                        className={`weight-quick-btn ${parseFloat(weightValue) === w.kg ? 'active' : ''}`}
                        onClick={() => {
                          handleWeightKgChange(String(w.kg));
                          if (weightUnit === 'g') {
                            weightGramsInputRef.current?.focus();
                          } else {
                            weightInputRef.current?.focus();
                          }
                        }}
                      >
                        {w.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Total Price & Summary Preview */}
            {weightValue && parseFloat(weightValue) > 0 && (
              <div className="weight-total-preview">
                <div className="weight-preview-left">
                  <span className="weight-preview-label">මුළු එකතුව / Total Price:</span>
                  <h2>Rs. {weightPrice ? Number(weightPrice).toFixed(2) : (weightItem.sellPrice * parseFloat(weightValue)).toFixed(2)}</h2>
                </div>
                <div className="weight-preview-right">
                  <span className="weight-preview-qty">{weightValue} kg</span>
                  <span className="weight-preview-sub">({weightGrams || Math.round(parseFloat(weightValue) * 1000)} g)</span>
                </div>
              </div>
            )}

            <div className="modal-actions mt-6">
              <Button variant="secondary" onClick={handleCloseWeightModal}>Cancel</Button>
              <Button onClick={addWeighedToCart} icon={<FiPlus />}>Add to Cart (Enter)</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Quick Reload Modal */}
      <Modal isOpen={reloadModal} onClose={() => setReloadModal(false)} title="⚡ Reload කළමනාකරණය / Reload Management" size="lg">
        <div className="quick-reload-modal-content">
          {/* Modal Header Tabs */}
          <div style={{ display: 'flex', borderBottom: '1px solid var(--border-color)', marginBottom: '16px', gap: '8px' }}>
            <button
              type="button"
              onClick={() => setReloadTab('new')}
              style={{
                padding: '8px 16px',
                border: 'none',
                borderBottom: reloadTab === 'new' ? '2px solid var(--primary-400)' : '2px solid transparent',
                background: 'none',
                color: reloadTab === 'new' ? 'var(--primary-400)' : 'var(--text-muted)',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              <FiZap /> ⚡ නව Reload එකක්
            </button>
            <button
              type="button"
              onClick={() => { setReloadTab('history'); fetchReloadModalHistory(); }}
              style={{
                padding: '8px 16px',
                border: 'none',
                borderBottom: reloadTab === 'history' ? '2px solid var(--primary-400)' : '2px solid transparent',
                background: 'none',
                color: reloadTab === 'history' ? 'var(--primary-400)' : 'var(--text-muted)',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              <FiSearch /> 🔍 සොයන්න & History ({reloadModalHistory.length})
            </button>
          </div>

          {reloadTab === 'new' ? (
            <div>
              {/* Network Selection */}
              <div className="form-group mb-4">
                <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '8px' }}>
                  {t('reload.selectNetwork')} / ජාලය තෝරන්න
                </label>
                <div className="network-selector-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(90px, 1fr))', gap: '8px' }}>
                  {NETWORKS.map(net => (
                    <button
                      key={net.id}
                      type="button"
                      className={`network-btn ${net.id} ${reloadNetwork === net.id ? 'active' : ''}`}
                      onClick={() => setReloadNetwork(net.id)}
                      style={{
                        padding: '10px 8px',
                        borderRadius: '8px',
                        border: reloadNetwork === net.id ? `2px solid ${net.color}` : '1px solid var(--border-color)',
                        background: reloadNetwork === net.id ? `${net.color}22` : 'var(--bg-glass)',
                        color: reloadNetwork === net.id ? net.color : 'var(--text-primary)',
                        fontWeight: 700,
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '4px'
                      }}
                    >
                      <FiZap style={{ fontSize: '16px', color: net.color }} />
                      <span>{net.name}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Phone Number Input */}
              <div className="form-group mb-4">
                <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
                  {t('reload.phoneNumber')} / දුරකථන අංකය{' '}
                  <span style={{ color: '#94a3b8', fontSize: '11px', fontWeight: 400 }}>(Optional)</span>
                </label>
                <div style={{ position: 'relative' }}>
                  <input
                    ref={reloadPhoneInputRef}
                    type="text"
                    placeholder="077XXXXXXX (Optional)"
                    value={reloadPhone}
                    onChange={(e) => handleReloadPhoneChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        reloadAmountInputRef.current?.focus();
                        reloadAmountInputRef.current?.select();
                      }
                    }}
                    className="search-input"
                    style={{ width: '100%', paddingLeft: '40px', fontSize: '1.1rem', fontWeight: 600 }}
                  />
                  <FiPhoneCall style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--primary-400)', fontSize: '18px' }} />
                </div>
              </div>

              {/* Amount Input & Preset Buttons */}
              <div className="form-group mb-4">
                <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
                  {t('reload.amount')} / මුදල (රු.)
                </label>
                <input
                  ref={reloadAmountInputRef}
                  type="number"
                  placeholder="0.00"
                  value={reloadAmount}
                  onChange={(e) => setReloadAmount(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddReloadToCart();
                    }
                  }}
                  className="search-input mb-2"
                  style={{ width: '100%', fontSize: '1.2rem', fontWeight: 700, color: 'var(--primary-400)' }}
                />
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {[50, 100, 200, 500, 1000].map(amt => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => { setReloadAmount(String(amt)); setTimeout(() => { reloadAmountInputRef.current?.focus(); }, 30); }}
                      style={{
                        padding: '6px 14px',
                        borderRadius: '20px',
                        border: '1px solid var(--border-color)',
                        background: reloadAmount === String(amt) ? 'var(--primary-500)' : 'rgba(255,255,255,0.05)',
                        color: reloadAmount === String(amt) ? '#fff' : 'var(--text-secondary)',
                        fontWeight: 600,
                        fontSize: '13px',
                        cursor: 'pointer'
                      }}
                    >
                      Rs. {amt}
                    </button>
                  ))}
                </div>
              </div>

              {/* USSD Box Preview */}
              {ussdCode && (
                <div className="ussd-box-preview" style={{ background: 'rgba(0,0,0,0.3)', padding: '12px', borderRadius: '8px', border: '1px solid var(--border-color)', marginBottom: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div>
                    <span style={{ fontSize: '12px', color: 'var(--text-muted)', display: 'block' }}>USSD Dial Code:</span>
                    <code style={{ fontSize: '1.1rem', fontWeight: 700, color: '#f59e0b', letterSpacing: '1px' }}>{ussdCode}</code>
                  </div>
                  <button
                    type="button"
                    onClick={handleCopyUSSD}
                    style={{ padding: '6px 12px', background: reloadCopied ? '#22c55e' : 'var(--primary-500)', border: 'none', borderRadius: '6px', color: '#fff', fontSize: '12px', fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}
                  >
                    {reloadCopied ? <FiCheck /> : <FiCopy />}
                    <span>{reloadCopied ? 'Copied!' : 'Copy Code'}</span>
                  </button>
                </div>
              )}

              {/* Modal Actions */}
              <div className="modal-actions mt-6" style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <Button variant="secondary" onClick={() => setReloadModal(false)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  onClick={handleDirectQuickReload}
                  disabled={actionLoading}
                  variant="secondary"
                  icon={<FiZap />}
                  style={{ borderColor: 'var(--primary-500)', color: 'var(--primary-400)' }}
                >
                  ⚡ වෙනම Reload කරන්න
                </Button>
                <Button
                  onClick={handleAddReloadToCart}
                  disabled={actionLoading}
                  icon={<FiShoppingCart />}
                >
                  🛒 කරත්තයට එකතු කරන්න
                </Button>
              </div>
            </div>
          ) : (
            /* History & Search Tab */
            <div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '12px' }}>
                <div>
                  <label style={{ fontSize: '12px', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>දුරකථන අංකය සොයන්න (Phone)</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type="text"
                      placeholder="077XXXXXXX..."
                      value={reloadModalSearch}
                      onChange={(e) => setReloadModalSearch(e.target.value)}
                      className="search-input"
                      style={{ width: '100%', paddingLeft: '32px', fontSize: '0.9rem' }}
                    />
                    <FiSearch style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                  </div>
                </div>
                <div>
                  <label style={{ fontSize: '12px', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>දිනය තෝරන්න (Date)</label>
                  <input
                    type="date"
                    value={reloadModalDate}
                    onChange={(e) => setReloadModalDate(e.target.value)}
                    className="search-input"
                    style={{ width: '100%', fontSize: '0.9rem' }}
                  />
                </div>
              </div>

              {/* Summary Bar */}
              {(() => {
                const filtered = reloadModalHistory.filter(r => {
                  if (reloadModalSearch.trim()) {
                    const cleanS = reloadModalSearch.trim().toLowerCase();
                    if (!r.phone?.toLowerCase().includes(cleanS) && !String(r.billNumber).includes(cleanS)) return false;
                  }
                  if (reloadModalDate) {
                    const dateObj = r.timestamp?.seconds ? new Date(r.timestamp.seconds * 1000) : (r.date ? new Date(r.date) : null);
                    if (!dateObj) return false;
                    const y = dateObj.getFullYear();
                    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
                    const d = String(dateObj.getDate()).padStart(2, '0');
                    if (`${y}-${m}-${d}` !== reloadModalDate) return false;
                  }
                  return true;
                });
                const tot = filtered.reduce((acc, r) => acc + (parseFloat(r.amount) || 0), 0);

                return (
                  <div>
                    <div style={{ padding: '8px 12px', background: 'rgba(59, 130, 246, 0.1)', border: '1px solid rgba(59, 130, 246, 0.3)', borderRadius: '8px', marginBottom: '12px', fontSize: '12px', color: '#60a5fa', display: 'flex', justifyContent: 'space-between' }}>
                      <span>සොයාගත් Reloads: <strong>{filtered.length}</strong></span>
                      <span>එකතුව: <strong>Rs. {tot.toFixed(2)}</strong></span>
                    </div>

                    <div style={{ maxHeight: '350px', overflowY: 'auto' }}>
                      {filtered.length > 0 ? (
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
                          <thead>
                            <tr style={{ borderBottom: '1px solid var(--border-color)', textAlign: 'left', color: 'var(--text-muted)' }}>
                              <th style={{ padding: '6px 4px' }}>දිනය / වේලාව</th>
                              <th style={{ padding: '6px 4px' }}>ජාලය</th>
                              <th style={{ padding: '6px 4px' }}>දුරකථන අංකය</th>
                              <th style={{ padding: '6px 4px', textAlign: 'right' }}>මුදල</th>
                              <th style={{ padding: '6px 4px', textAlign: 'right' }}>Print</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filtered.map(item => {
                              return (
                                <tr key={item.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                                  <td style={{ padding: '6px 4px', color: 'var(--text-muted)', fontSize: '11px' }}>
                                    {formatSriLankaDateTime(item.timestamp || item.date)}
                                  </td>
                                  <td style={{ padding: '6px 4px', textTransform: 'capitalize', fontWeight: 600 }}>{item.network}</td>
                                  <td style={{ padding: '6px 4px', fontWeight: 'bold' }}>{item.phone}</td>
                                  <td style={{ padding: '6px 4px', textAlign: 'right', fontWeight: 'bold', color: 'var(--success-400)' }}>Rs. {parseFloat(item.amount || 0).toFixed(2)}</td>
                                  <td style={{ padding: '6px 4px', textAlign: 'right' }}>
                                    <button
                                      type="button"
                                      onClick={() => generateReloadReceiptPDF(item)}
                                      style={{ background: 'none', border: 'none', color: 'var(--primary-400)', cursor: 'pointer' }}
                                    >
                                      <FiPrinter />
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      ) : (
                        <p style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-muted)' }}>තොරතුරු හමු නොවීය (No matching reload history).</p>
                      )}
                    </div>
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      </Modal>

      {/* Milling Calculator Modal (වී කෙටීම / පොල් කෙටීම) */}
      <Modal
        isOpen={millingModal}
        onClose={() => setMillingModal(false)}
        title="🌾 🥥 කෙටීමේ ගාස්තු ගණකය (Milling Calculator)"
      >
        <div style={{ padding: '0.5rem 0' }}>
          {/* Service Type Selection */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1.25rem' }}>
            <button
              type="button"
              onClick={() => handleSelectMillingType('wee')}
              style={{
                padding: '0.85rem 0.5rem',
                borderRadius: '12px',
                border: millingType === 'wee' ? '2px solid #eab308' : '1px solid var(--border-color)',
                background: millingType === 'wee' ? 'rgba(234, 179, 8, 0.15)' : 'var(--bg-glass)',
                color: millingType === 'wee' ? '#eab308' : 'var(--text-primary)',
                fontWeight: '700',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '4px',
                fontSize: '1rem',
                transition: 'all 0.2s ease'
              }}
            >
              <span style={{ fontSize: '1.5rem' }}>🌾</span>
              <span>වී කෙටීම</span>
              <span style={{ fontSize: '0.8rem', opacity: 0.85 }}>Rs. 7.00 / kg</span>
              <span style={{ fontSize: '0.7rem', opacity: 0.75, fontWeight: 700, marginTop: '2px' }}>[ ◄ Left / Up ]</span>
            </button>

            <button
              type="button"
              onClick={() => handleSelectMillingType('pol')}
              style={{
                padding: '0.85rem 0.5rem',
                borderRadius: '12px',
                border: millingType === 'pol' ? '2px solid #ea580c' : '1px solid var(--border-color)',
                background: millingType === 'pol' ? 'rgba(234, 88, 12, 0.15)' : 'var(--bg-glass)',
                color: millingType === 'pol' ? '#ea580c' : 'var(--text-primary)',
                fontWeight: '700',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '4px',
                fontSize: '1rem',
                transition: 'all 0.2s ease'
              }}
            >
              <span style={{ fontSize: '1.5rem' }}>🥥</span>
              <span>පොල් කෙටීම</span>
              <span style={{ fontSize: '0.8rem', opacity: 0.85 }}>Rs. 65.00 / kg</span>
              <span style={{ fontSize: '0.7rem', opacity: 0.75, fontWeight: 700, marginTop: '2px' }}>[ Right / Down ► ]</span>
            </button>
          </div>

          {/* Input Form */}
          <form onSubmit={(e) => { e.preventDefault(); handleAddMillingToCart(); }}>
            <div style={{ marginBottom: '1.25rem' }}>
              <label style={{ display: 'block', marginBottom: '0.5rem', fontWeight: 600, fontSize: '0.9rem' }}>
                කෙටූ කිලෝග්‍රෑම් ගණන (Kg):
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  ref={millingKgInputRef}
                  type="number"
                  step="0.01"
                  min="0.01"
                  placeholder="0.00"
                  value={millingKg}
                  onChange={(e) => setMillingKg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      handleSelectMillingType('wee');
                    } else if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      handleSelectMillingType('pol');
                    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                      e.preventDefault();
                      handleSelectMillingType(millingType === 'wee' ? 'pol' : 'wee');
                    }
                  }}
                  style={{
                    width: '100%',
                    padding: '0.75rem 1rem',
                    fontSize: '1.25rem',
                    fontWeight: 700,
                    borderRadius: '10px',
                    border: '2px solid var(--primary-400)',
                    background: 'var(--bg-card)',
                    color: 'var(--text-primary)'
                  }}
                />
                <span style={{ position: 'absolute', right: '14px', top: '50%', transform: 'translateY(-50%)', fontWeight: 700, color: 'var(--text-secondary)' }}>
                  Kg
                </span>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '1.25rem' }}>
              <div style={{ flex: 1 }}>
                <label style={{ display: 'block', marginBottom: '0.25rem', fontSize: '0.8rem', opacity: 0.8 }}>
                  1 Kg සඳහා ගාස්තුව (Rs):
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={millingRate}
                  onChange={(e) => setMillingRate(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '0.5rem 0.75rem',
                    borderRadius: '8px',
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-glass)',
                    color: 'var(--text-primary)',
                    fontWeight: 600
                  }}
                />
              </div>
            </div>

            {/* Live Amount Calculation Display Box */}
            <div style={{
              background: millingType === 'wee' ? 'linear-gradient(135deg, rgba(234, 179, 8, 0.2), rgba(234, 179, 8, 0.05))' : 'linear-gradient(135deg, rgba(234, 88, 12, 0.2), rgba(234, 88, 12, 0.05))',
              border: `2px solid ${millingType === 'wee' ? '#eab308' : '#ea580c'}`,
              borderRadius: '12px',
              padding: '1rem',
              textAlign: 'center',
              marginBottom: '1.5rem'
            }}>
              <div style={{ fontSize: '0.85rem', fontWeight: 600, opacity: 0.9, marginBottom: '4px' }}>
                ගණනය කළ මුළු ගාස්තුව (Total):
              </div>
              <div style={{ fontSize: '1.8rem', fontWeight: 800, color: millingType === 'wee' ? '#eab308' : '#ea580c' }}>
                Rs. {((parseFloat(millingKg) || 0) * (parseFloat(millingRate) || 0)).toFixed(2)}
              </div>
              {parseFloat(millingKg) > 0 && (
                <div style={{ fontSize: '0.8rem', opacity: 0.8, marginTop: '4px' }}>
                  ({parseFloat(millingKg)} Kg × Rs. {parseFloat(millingRate) || 0})
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: '0.75rem' }}>
              <Button
                type="button"
                variant="secondary"
                onClick={() => setMillingModal(false)}
                fullWidth
              >
                අවලංගු කරන්න
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={!parseFloat(millingKg) || parseFloat(millingKg) <= 0}
                fullWidth
              >
                🛒 බිලට එක් කරන්න
              </Button>
            </div>
          </form>
        </div>
      </Modal>

      {/* Custom Item Modal (නොමැති භාණ්ඩ) */}
      <Modal isOpen={customItemModal} onClose={() => setCustomItemModal(false)} title="✏️ නොමැති භාණ්ඩයක් බිලට එකතු කරන්න / Add Custom Item">
        <div className="custom-item-modal-content">
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '16px', lineHeight: '1.5' }}>
            පද්ධතියේ නොමැති භාණ්ඩයක් සෘජුවම බිලට එකතු කරන්න. (නම ඇතුළත් නොකළහොත් "වෙනත් භාණ්ඩ" ලෙස සටහන් වේ)
          </p>

          {/* Item Name */}
          <div className="form-group mb-4">
            <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
              භාණ්ඩයේ නම / Item Name <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: '12px' }}>(විකල්පයි / Optional)</span>
            </label>
            <div style={{ position: 'relative' }}>
              <input
                type="text"
                placeholder="වෙනත් භාණ්ඩ (උදා: බිස්කට්, පාන්...)"
                value={customItemName}
                onChange={(e) => setCustomItemName(e.target.value)}
                className="search-input"
                style={{ width: '100%', paddingLeft: '40px', fontSize: '1rem', fontWeight: 600 }}
                autoFocus
                onKeyPress={(e) => e.key === 'Enter' && handleAddCustomItem()}
              />
              <FiEdit3 style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--success-400)', fontSize: '18px' }} />
            </div>
          </div>

          {/* Marked Price (Optional) */}
          <div className="form-group mb-4">
            <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
              සඳහන් මිල / Marked Price (MRP) <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: '12px' }}>(විකල්පයි / Optional)</span>
            </label>
            <div style={{ position: 'relative' }}>
              <input
                type="number"
                step="0.01"
                placeholder="0.00"
                value={customItemMarkedPrice}
                onChange={(e) => setCustomItemMarkedPrice(e.target.value)}
                className="search-input"
                style={{ width: '100%', paddingLeft: '40px', fontSize: '1rem', fontWeight: 600 }}
              />
              <FiDollarSign style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', fontSize: '18px' }} />
            </div>
          </div>

          {/* Item Price */}
          <div className="form-group mb-4">
            <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
              අපේ මිල / Selling Price (Rs.)
            </label>
            <div style={{ position: 'relative' }}>
              <input
                ref={customItemPriceRef}
                type="number"
                step="0.01"
                placeholder="0.00"
                value={customItemPrice}
                onChange={(e) => setCustomItemPrice(e.target.value)}
                className="search-input"
                style={{ width: '100%', paddingLeft: '40px', fontSize: '1.2rem', fontWeight: 700, color: 'var(--success-400)' }}
                autoFocus
                onKeyPress={(e) => e.key === 'Enter' && handleAddCustomItem()}
              />
              <FiDollarSign style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--success-400)', fontSize: '18px' }} />
            </div>
          </div>

          {/* Item Quantity */}
          <div className="form-group mb-4">
            <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
              ප්‍රමාණය / Quantity
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <button
                type="button"
                onClick={() => setCustomItemQty(String(Math.max(1, (parseInt(customItemQty) || 1) - 1)))}
                style={{ width: '40px', height: '40px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'var(--bg-glass)', color: 'var(--text-primary)', fontWeight: 700, fontSize: '18px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                <FiMinus />
              </button>
              <input
                type="number"
                min="1"
                value={customItemQty}
                onChange={(e) => setCustomItemQty(e.target.value)}
                className="search-input"
                style={{ width: '80px', textAlign: 'center', fontSize: '1.2rem', fontWeight: 700 }}
              />
              <button
                type="button"
                onClick={() => setCustomItemQty(String((parseInt(customItemQty) || 1) + 1))}
                style={{ width: '40px', height: '40px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'var(--bg-glass)', color: 'var(--text-primary)', fontWeight: 700, fontSize: '18px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                <FiPlus />
              </button>
            </div>
          </div>

          {/* Total Preview */}
          {customItemPrice && parseFloat(customItemPrice) > 0 && (
            <div style={{ background: 'rgba(34, 197, 94, 0.1)', border: '1px solid rgba(34, 197, 94, 0.3)', borderRadius: '8px', padding: '12px', marginBottom: '16px', textAlign: 'center' }}>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)', display: 'block' }}>එකතුව / Total</span>
              <span style={{ fontSize: '1.4rem', fontWeight: 800, color: '#22c55e' }}>
                Rs. {(parseFloat(customItemPrice) * (parseInt(customItemQty) || 1)).toFixed(2)}
              </span>
            </div>
          )}

          {/* Modal Actions */}
          <div className="modal-actions mt-6" style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setCustomItemModal(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              onClick={handleAddCustomItem}
              icon={<FiShoppingCart />}
              style={{ background: 'var(--success-500)' }}
            >
              🛒 කරත්තයට එකතු කරන්න
            </Button>
          </div>
        </div>
      </Modal>

      {/* Bag Price Modal [0] */}
      <Modal isOpen={bagModal} onClose={() => { setBagModal(false); setBagPrice(''); }} title="🛍️ බෑග් මිල ඇතුළත් කරන්න / Enter Bag Price">
        <div style={{ padding: '4px' }}>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '16px', lineHeight: '1.5' }}>
            බෑග් එකේ මිල (Rs.) ඇතුළත් කර <strong>Enter</strong> ඔබන්න.
          </p>
          <div className="form-group mb-4">
            <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
              බෑග් මිල / Bag Price (Rs.)
            </label>
            <div style={{ position: 'relative' }}>
              <input
                ref={bagPriceInputRef}
                type="number"
                step="0.01"
                placeholder="0.00"
                value={bagPrice}
                onChange={(e) => setBagPrice(e.target.value)}
                className="search-input"
                style={{ width: '100%', paddingLeft: '40px', fontSize: '1.4rem', fontWeight: 800, color: '#f97316' }}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleConfirmBag();
                  }
                }}
              />
              <FiDollarSign style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#f97316', fontSize: '20px' }} />
            </div>
          </div>

          {/* Price Preview */}
          {bagPrice && parseFloat(bagPrice) > 0 && (
            <div style={{ background: 'rgba(249, 115, 22, 0.1)', border: '1px solid rgba(249, 115, 22, 0.3)', borderRadius: '8px', padding: '12px', marginBottom: '16px', textAlign: 'center' }}>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)', display: 'block' }}>බෑග් මිල</span>
              <span style={{ fontSize: '1.6rem', fontWeight: 800, color: '#f97316' }}>
                Rs. {parseFloat(bagPrice).toFixed(2)}
              </span>
            </div>
          )}

          {/* Modal Actions */}
          <div className="modal-actions mt-6" style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => { setBagModal(false); setBagPrice(''); }}>
              Cancel
            </Button>
            <Button
              onClick={handleConfirmBag}
              icon={<FiShoppingCart />}
              style={{ background: '#f97316' }}
            >
              🛒 Cart එකට එකතු කරන්න
            </Button>
          </div>
        </div>
      </Modal>
      {/* Edit Cart Item Price/Discount Modal */}
      <Modal isOpen={editCartItemModal} onClose={() => setEditCartItemModal(false)} title="🏷️ මිල / Discount වෙනස් කිරීම">
        <div style={{ padding: '4px' }}>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '16px' }}>
            <strong>{editingCartItem?.name}</strong> සඳහා සඳහන් මිල හෝ අපේ විකුණුම් මිල වෙනස් කරන්න.
          </p>
          <div className="form-group mb-4">
            <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
              සඳහන් මිල / Marked Price (MRP - Rs.) <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: '12px' }}>(විකල්පයි)</span>
            </label>
            <input
              type="number"
              step="0.01"
              placeholder="0.00"
              value={editMarkedPrice}
              onChange={(e) => setEditMarkedPrice(e.target.value)}
              className="search-input"
              style={{ width: '100%', fontSize: '1rem', fontWeight: 600 }}
            />
          </div>
          <div className="form-group mb-4">
            <label className="input-label" style={{ fontWeight: 600, display: 'block', marginBottom: '6px' }}>
              අපේ මිල / Selling Price (Rs.)
            </label>
            <input
              type="number"
              step="0.01"
              placeholder="0.00"
              value={editSellPrice}
              onChange={(e) => setEditSellPrice(e.target.value)}
              className="search-input"
              style={{ width: '100%', fontSize: '1.2rem', fontWeight: 700, color: 'var(--success-400)' }}
            />
          </div>
          {editMarkedPrice && editSellPrice && parseFloat(editMarkedPrice) > parseFloat(editSellPrice) && (
            <div style={{ background: 'rgba(59, 130, 246, 0.1)', border: '1px solid rgba(59, 130, 246, 0.3)', borderRadius: '8px', padding: '10px', marginBottom: '16px', textAlign: 'center' }}>
              <span style={{ fontSize: '12px', color: '#60a5fa', display: 'block' }}>පාරිභෝගිකයාට ලැබෙන ලාභය (Discount / Unit)</span>
              <span style={{ fontSize: '1.2rem', fontWeight: 800, color: '#38bdf8' }}>
                Rs. {(parseFloat(editMarkedPrice) - parseFloat(editSellPrice)).toFixed(2)}
              </span>
            </div>
          )}
          <div className="modal-actions mt-6" style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setEditCartItemModal(false)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={handleSaveCartItemPrice} style={{ background: 'var(--primary-500)' }}>
              💾 සුරකින්න (Save)
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
