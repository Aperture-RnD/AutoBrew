// SPDX-License-Identifier: UNLICENSED
/**
 * AWS CommandPublisher: IoT Data Plane `Publish` (HTTPS, SigV4, QoS 1) as the sendCommand
 * Lambda's role, whose policy allows `iot:Publish` on `topic/autobrew/v1/gw/*\/node/*\/cmd`
 * only. The account's ATS data endpoint is resolved at cold start with
 * `iot:DescribeEndpoint`, so no endpoint is ever written into code, config or env vars.
 */
import { DescribeEndpointCommand, IoTClient } from "@aws-sdk/client-iot";
import { IoTDataPlaneClient, PublishCommand } from "@aws-sdk/client-iot-data-plane";
import type { CommandPublisher } from "../../core/ports.ts";

/** Creates a publisher for the current account/region (one DescribeEndpoint per container). */
export async function createIotPublisher(): Promise<CommandPublisher> {
  const iot = new IoTClient({});
  const ep = await iot.send(new DescribeEndpointCommand({ endpointType: "iot:Data-ATS" }));
  if (ep.endpointAddress === undefined) throw new Error("no IoT data endpoint");
  const data = new IoTDataPlaneClient({ endpoint: `https://${ep.endpointAddress}` });
  return {
    publish: async (topic, payload) => {
      await data.send(
        new PublishCommand({ topic, qos: 1, retain: false, payload: Buffer.from(payload, "utf8") }),
      );
    },
  };
}
