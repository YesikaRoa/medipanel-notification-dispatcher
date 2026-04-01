import { Client } from '@neondatabase/serverless';

export interface Env {
	DATABASE_URL: string;
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		if (request.method !== "POST") {
			return new Response("MediPanel Worker is active", { status: 200 });
		}

		const client = new Client(env.DATABASE_URL);

		try {
			const body = await request.json() as any;
			console.log("Evento recibido del Backend:", body);

			await client.connect();

			const userId = body.payload?.professional_user_id;
			const action = body.action || 'DESCONOCIDA';

			if (!userId) {
				throw new Error("professional_user_id no definido");
			}

			let content = `System notification: ${action}`;

			if (action === 'STATUS_CHANGED') {
				content = `Appointment #${body.payload.appointment_id} changed to status: ${body.payload.new_status}`;
			} else if (action === 'CREATED_BY_ADMIN') {
				content = `Appointment #${body.payload.appointment_id} created by admin`;
			}

			const type = action === 'STATUS_CHANGED' ? 'appointment' : 'reminder';

			const query = `
				INSERT INTO notification (user_id, content, type, status, created_at, updated_at)
				VALUES ($1, $2, $3, $4, NOW(), NOW())
				RETURNING id;
			`;

			const res = await client.query(query, [userId, content, type, 'unread']);

			return new Response(JSON.stringify({
				success: true,
				insertedId: res.rows[0].id
			}), {
				headers: { "Content-Type": "application/json" },
			});

		} catch (err: any) {
			console.error("Error en el Worker:", err.message);
			return new Response(JSON.stringify({ error: err.message }), {
				status: 500,
				headers: { "Content-Type": "application/json" }
			});
		} finally {
			ctx.waitUntil(client.end());
		}
	},

	async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
		console.log("Cron Trigger ejecutado...");

		const client = new Client(env.DATABASE_URL);

		try {
			await client.connect();

			// Cambiado a 90 minutos para compensar que el cron corre cada 50 minutos 
			// Así garantizamos avisar con entre 40 y 90 minutos de antelación a cada cita
			const fetchQuery = `
				SELECT 
					a.id,
					a.scheduled_at,
					pr.user_id AS professional_user_id
				FROM appointment a
				JOIN professional pr ON a.professional_id = pr.id
				JOIN users u ON pr.user_id = u.id
				WHERE a.status = 'confirmed'
				  AND a.reminder_sent IS NOT TRUE
				  AND u.role_id = 3
				  AND a.scheduled_at BETWEEN NOW() AND (NOW() + INTERVAL '90 minutes');
			`;

			const res = await client.query(fetchQuery);
			const appointments = res.rows;

			console.log(`Se encontraron ${appointments.length} citas`);

			for (const appt of appointments) {
				try {
					const appointmentDate = new Date(appt.scheduled_at);

					const formattedDate = appointmentDate.toLocaleDateString('en-US', {
						timeZone: 'America/Caracas',
						year: 'numeric',
						month: 'long',
						day: 'numeric',
					});

					const formattedTime = appointmentDate.toLocaleTimeString('en-US', {
						timeZone: 'America/Caracas',
						hour: '2-digit',
						minute: '2-digit',
					});

					const content = `You have a scheduled appointment (ID #${appt.id}) on ${formattedDate} at ${formattedTime}. Please ensure you are available at the indicated time.`;

					const insertNotification = `
						INSERT INTO notification (user_id, content, type, status, created_at, updated_at)
						VALUES ($1, $2, 'reminder', 'unread', NOW(), NOW());
					`;

					await client.query(insertNotification, [appt.professional_user_id, content]);

					await client.query(`
						UPDATE appointment
						SET reminder_sent = true, updated_at = NOW()
						WHERE id = $1;
					`, [appt.id]);

				} catch (err: any) {
					console.error(`Error en cita ${appt.id}:`, err.message);
				}
			}

		} catch (err: any) {
			console.error("Error en el cron:", err.message);
		} finally {
			ctx.waitUntil(client.end());
		}
	},
};