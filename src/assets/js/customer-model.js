"use strict";

import { createApp, ref } from 'vue';
//import BookingPressUI from './bookingpress-ui.min.js';

const BookingPressConfig = window.BookingPressConfig;

const rest_url = BookingPressConfig.rest_url;
function getModuleData(moduleId) {
    const el = document.getElementById(`wp-script-module-data-${moduleId}`);

    if (!el) {
        return {};
    }

    try {
        return JSON.parse(el.textContent || '{}');
    } catch (error) {
        console.error('Failed to parse module data:', error);
        return {};
    }
}

document.addEventListener('DOMContentLoaded', () => {
    initNewCustomerDialog();
});

const initNewCustomerDialog = () => {
    const moduleData = getModuleData('bookingpress-appointment-model');    

    const customerExternalAddonData = window.BookingPressCustomerExternalData || {};

    const BookingPressCustomerDialogConfig = {
        data() {
            let ModelConfigData = {
                customer: {
                    update_id: 0,
                    avatar_url: '',
                    avatar_name: '',
                    wp_user: '',
                    firstname: '',
                    lastname: '',
                    email: '',
                    customer_phone_country: moduleData.customer_phone_country,
                    phone: '',
                    username: '',
                    note: '',
                    wordpress_user_id: 0,
                    bpa_customer_field: moduleData?.customer?.bpa_customer_field || {},
                },
                wpUsersList: [],
                vue_tel_mode: 'international',
                vue_tel_auto_format: true,
                bookingpress_tel_input_props: moduleData.bookingpress_tel_input_props,
                rules: {
                    wp_user: [
                        { required: moduleData.allow_customer_wp_user_create, message: 'Please select WordPress user', trigger: 'blur' }
                    ],
                    username: [
                        { required: true, message: 'Please enter username', trigger: 'blur' }
                    ],
                    firstname: [
                        { required: true, message: 'Please enter first name', trigger: 'blur' }
                    ],
                    lastname: [
                        { required: true, message: 'Please enter last name', trigger: 'blur' }
                    ],
                    email: [
                        { required: true, message: 'Please enter email', trigger: 'blur' }
                    ]
                },
                openCustomerModal: false,
                closeCustomerModalOnEscape: true,
                is_disabled: false,
                is_display_save_loader: '0',
                cusShowFileList: false,
                customer_avatar_list: [],
                bookingpress_customer_fields: typeof moduleData.bookingpress_customer_fields !== 'undefined' ? moduleData.bookingpress_customer_fields : [],
                ...customerExternalAddonData
            };
            ModelConfigData = wp.hooks.applyFilters( 'bookingpress_customer_dialog_model_data', ModelConfigData );
            return ModelConfigData;
        },
        methods: {
            open_customer_model(){
                document.body.classList.add('el-popup-parent--hidden');
            },
            close_customer_model(){
                document.body.classList.remove('el-popup-parent--hidden');
            },
            bookingpress_get_existing_user_details(event) {
                
                if ('add_new' != event) {
                    fetch(rest_url + '/customer/get_existing_user_details', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-WP-Nonce': BookingPressConfig.rest_nonce,
                        },
                        body: JSON.stringify({
                            wordpress_user_id: event,
                        })
                    })
                        .then(response => response.json())
                        .then(rest_response => {
                            this.customer.username = rest_response.data.username;
                            this.customer.firstname = rest_response.data.user_firstname;
                            this.customer.lastname = rest_response.data.user_lastname;
                            this.customer.email = rest_response.data.user_email;
                        });
                }
            },
            get_wordpress_users(query) {
                if (query !== '') {
                    fetch(rest_url + '/customer/fetch_wp_users', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-WP-Nonce': BookingPressConfig.rest_nonce,
                        },
                        body: JSON.stringify({
                            query: query,
                            wordpress_user_id: this.customer.wordpress_user_id
                        })
                    })
                        .then(response => response.json())
                        .then(rest_response => {
                            this.wpUsersList = rest_response.data;
                        });
                } else {
                    this.wpUsersList = [];
                }
            },
            bookingpress_phone_country_change_func(bookingpress_country_obj) {
                const vm = this
                var bookingpress_selected_country = bookingpress_country_obj.iso2
                vm.customer.customer_phone_country = bookingpress_selected_country
                vm.customer.customer_phone_dial_code = bookingpress_country_obj.dialCode;
            },
            openCustomerDialog() {
                this.openCustomerModal = true;
            },
            closeCustomerDialog() {
                const form = this.$refs.customer;
                form.resetFields();
                this.openCustomerModal = false;
                this.resetForm();
                if( 'undefined' != typeof window.BookingPressAppointmentDialog ){
                    window.BookingPressAppointmentDialog.appointment_formdata.appointment_selected_customer = '';
                }                
                if( 'undefined' != typeof window.PackageOrderModelApp ){
                    window.PackageOrderModelApp.package_formdata.package_selected_customer = '';
                }
            },
            resetForm() {                        
                const vm2 = this;
                vm2.customer.update_id = 0;
                vm2.customer.username = '';
                vm2.customer.wp_user = '';
                vm2.customer.firstname = '';
                vm2.customer.lastname = '';
                vm2.customer.email = '';
                vm2.customer.phone = '';
                vm2.customer.note = '';
                vm2.customer.password = '';
                vm2.customer.avatar_list = [];
                vm2.customer.avatar_url = '';
                vm2.customer.avatar_name = '';
                vm2.customer.customer_phone_country = window.BookingPressCustomerDialog.$data.bookingpress_tel_input_props.defaultCountry;
                vm2.wordpress_user_id = '';
                vm2._wpnonce = BookingPressConfig._wpnonce                
                wp.hooks.doAction( 'bookingpress_reset_customer_fields_data' );
            },
            saveCustomerDetails() {
                const form = this.$refs.customer;
                if (!form || typeof form.validate !== 'function') {
                    console.error('Form ref does not expose validate()');
                    return;
                }

                form.validate((valid) => {
                    valid = wp.hooks.applyFilters('bookingpress_modify_request_after_validation', valid);
                    if (valid) {
                        this.is_disabled = true;
                        this.is_display_save_loader = '1';
                        fetch(rest_url + '/customer/create', {
                            method: 'POST',
                            credentials: 'same-origin',
                            headers: {
                                'Content-Type': 'application/json',
                                'X-WP-Nonce': BookingPressConfig.rest_nonce,
                            },
                            body: JSON.stringify({
                                customer_data: this.customer
                            })
                        })
                            .then(response => response.json())
                            .then(rest_response => {
                                this.is_disabled = false;
                                this.is_display_save_loader = '0';
                                
                                if (rest_response.data.variant == 'success') {
                                    this.closeCustomerDialog();
                                    
                                    if ('undefined' != typeof window.CustomerLoader) {
                                        window.CustomerLoader.loadCustomers();
                                    }

                                    this.customer.update_id = rest_response.data.customer_id;
                                    if ('undefined' != typeof window.BookingPressAppointmentDialog) {
                                        window.BookingPressAppointmentDialog.bookingpress_get_customer_list({ customer_id: rest_response.data.customer_id });
                                    }
                                    if ('undefined' != typeof window.PackageOrderModelApp) {
                                        window.PackageOrderModelApp.bookingpress_get_customer_list({ customer_id: rest_response.data.customer_id });
                                    }
                                    this.$notify({
                                        title: rest_response.data.title,
                                        message: rest_response.data.msg,
                                        type: rest_response.data.variant,
                                        customClass: rest_response.data.variant + '_notification',
                                        duration: BookingPressConfig.notification_timeout
                                    });
                                } else {
                                    this.$notify({
                                        title: 'Error',
                                        message: rest_response.message,
                                        type: 'error',
                                        customClass: 'error_notification',
                                        duration: BookingPressConfig.notification_timeout
                                    });
                                }
                            })
                            .catch(error => {
                                this.is_disabled = false;
                                this.is_display_save_loader = '0';
                                this.$notify({
                                    title: 'Error',
                                    message: 'Something went wrong while saving customer',
                                    type: 'error',
                                    customClass: 'error_notification',
                                    duration: BookingPressConfig.notification_timeout
                                });
                            });
                    }
                });
            },
            bookingpress_upload_customer_avatar_func(response ,file, fileList) {

                const vm2 = this;

                const formData = new FormData();
                formData.append("file", file.raw);
                fetch(rest_url + '/customer/upload_avatar', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'X-WP-Nonce': BookingPressConfig.rest_nonce
                    },
                    body: formData
                })
               .then(res => res.json())
                .then(response => {
                    if (response.error === 1) {
                        vm2.bookingpress_image_upload_err(response.msg, file, fileList);
                        vm2.customer.avatar_url = '';
                        vm2.customer.avatar_name = '';
                        vm2.$refs.avatarRef.clearFiles();
                    } else {
                        vm2.customer.avatar_url = response.upload_url;
                        vm2.customer.avatar_name = response.upload_file_name;
                    }
                });
            },
            
            bookingpress_image_upload_limit(files, fileList) {
                const vm2 = this
                if (vm2.customer.avatar_url != '') {
                    vm2.$notify({
                        title: 'Error',
                        message: 'Multiple files not allowed',
                        type: 'error',
                        duration: 10000,
                    });
                }
            },
            bookingpress_image_upload_err(err, file, fileList) {
                const vm2 = this
                var bookingpress_err_msg = 'Something went wrong';
                if (err != '' || err != undefined) {
                    bookingpress_err_msg = err
                }
                vm2.$notify({
                    title: 'Error',
                    message: bookingpress_err_msg,
                    type: 'error',
                    duration: 10000,
                });
            },
            bookingpress_remove_customer_avatar(file, fileList) {
                const vm = this;
                if (!vm.customer.avatar_url) {
                    return;
                }
                fetch(rest_url + '/customer/remove_avatar', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-WP-Nonce': BookingPressConfig.rest_nonce,
                    },
                    body: JSON.stringify({
                        upload_file_url: vm.customer.avatar_url
                    })
                })
                .then(res => res.json())
                .then(rest_response => {
                    if (rest_response.error) {
                        vm.$notify({
                            title: 'Error',
                            message: rest_response.msg || 'Failed to remove avatar',
                            type: 'error',
                            duration: BookingPressConfig.notification_timeout
                        });
                        return;
                    }

                    vm.customer.avatar_url = '';
                    vm.customer.avatar_name = '';
                    vm.$refs.avatarRef.clearFiles();

                    vm.$notify({
                        title: rest_response.title || 'Success',
                        message: rest_response.msg || 'Avatar removed',
                        type: rest_response.variant || 'success',
                        duration: BookingPressConfig.notification_timeout
                    });

                })
                .catch(error => {
                    console.log(error);

                    vm.$notify({
                        title: 'Error',
                        message: 'Something went wrong',
                        type: 'error',
                        duration: BookingPressConfig.notification_timeout
                    });
                });
            },
            checkUploadedFile(file) {
                const vm2 = this
                if (file.type != 'image/jpeg' && file.type != 'image/png' && file.type != 'image/webp') {
                    vm2.$notify({
                        title: 'Error',
                        message: 'Please upload jpg/png file only',
                        type: 'error',
                        duration: 10000,
                    });
                    return false
                } else {
                    var bpa_image_size = parseInt(file.size / 1000000);
                    if (bpa_image_size > 1) {
                        vm2.$notify({
                            title: 'Error',
                            message: 'Please upload maximum 1 MB file only',
                            type: 'error',
                            duration: 10000,
                        });
                        return false
                    }
                }
            }
        }
    }

    const BookingPressCustomerDialog = createApp(BookingPressCustomerDialogConfig);
    BookingPressCustomerDialog.use(BookingPressUI);
    window.BookingPressCustomerDialog = BookingPressCustomerDialog.mount('#customer_add_modal');
}